// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helpers for Wave 31-1 Ly Auto-Close Autopilot (#13374).
// All arithmetic uses decimal.js (@ludy/l10n-vn money helpers); zero JS floating point math for amounts.
// Supports Vietnam TT133, Vietnam TT99, and international regimes (US GAAP, UK GAAP, IFRS for SMEs).
import {
  CLOSE_AUTOPILOT_PACK_VERSION,
  CLOSE_AUTOPILOT_STEP_KEYS,
  CLOSE_AUTOPILOT_STEPS_MAX,
  closeAutopilotPackKey,
  type AccountingRegime,
  type CloseAutopilotStep,
  type CloseAutopilotStepKey,
  type CloseAutopilotSummary,
  type FinanceCloseAutopilotPreviewResult,
} from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { canonical } from './money.ts';

export { closeAutopilotPackKey };

export const CLOSE_AUTOPILOT_VN_ONLY_STEPS: ReadonlySet<CloseAutopilotStepKey> = new Set([
  'missing_invoices',
  'vat_offset',
]);

export function isVnOnlyCloseAutopilotStep(key: CloseAutopilotStepKey): boolean {
  return CLOSE_AUTOPILOT_VN_ONLY_STEPS.has(key);
}

/**
 * Returns the canonical regime-aware account codes associated with a close autopilot step.
 * Keeps parity across TT133, TT99, US GAAP, UK GAAP, and IFRS for SMEs without hardcoding
 * a single chart.
 */
export function accountCodesForCloseStep(
  regime: AccountingRegime,
  stepKey: CloseAutopilotStepKey,
): string[] {
  switch (stepKey) {
    case 'bank_reconciliation':
      return [accountFor(regime, 'bank_account')];
    case 'uncategorized_expenses':
      return [accountFor(regime, 'operating_expense'), accountFor(regime, 'accounts_payable')];
    case 'missing_invoices':
      return [accountFor(regime, 'vat_input'), accountFor(regime, 'accounts_payable')];
    case 'pending_overhead_allocation':
      if (regime === 'tt133') return ['6421', '6422', '642'];
      if (regime === 'tt99') return ['641', '642'];
      return [
        accountFor(regime, 'selling_expense'),
        accountFor(regime, 'admin_expense'),
        accountFor(regime, 'operating_expense'),
      ];
    case 'depreciation_allocation':
      return [accountFor(regime, 'accumulated_depreciation'), accountFor(regime, 'prepaid_expenses')];
    case 'recurring_expenses':
      return [
        accountFor(regime, 'operating_expense'),
        accountFor(regime, 'cash_on_hand'),
        accountFor(regime, 'bank_account'),
      ];
    case 'vat_offset':
      return [accountFor(regime, 'vat_input'), accountFor(regime, 'vat_output')];
    case 'cit_proposal':
      return [accountFor(regime, 'income_tax_expense'), accountFor(regime, 'income_tax_payable')];
    case 'accrual_proposals':
      return [accountFor(regime, 'accrued_expenses'), accountFor(regime, 'operating_expense')];
    case 'lock_blockers':
      return [accountFor(regime, 'pnl_summary')];
  }
}

/**
 * Sums decimal money strings with decimal.js and returns a canonical decimal string.
 * Empty/nullish entries are treated as zero; invalid numeric text is skipped safely.
 */
export function sumDecimalAmounts(amounts: ReadonlyArray<string | null | undefined>): string {
  let total = money('0');
  for (const raw of amounts) {
    if (raw === null || raw === undefined) continue;
    const trimmed = raw.trim();
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) continue;
    total = total.plus(money(trimmed));
  }
  return canonical(total);
}

/**
 * Normalizes a non-negative or signed decimal string using decimal.js (falls back to '0' if blank).
 */
export function normalizeCloseDecimal(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '0';
  const trimmed = raw.trim();
  if (trimmed === '' || !/^-?\d+(\.\d+)?$/.test(trimmed)) return '0';
  const d = new Decimal(trimmed);
  return d.isZero() ? '0' : canonical(money(d));
}

export function isPositiveDecimal(raw: string): boolean {
  try {
    return new Decimal(raw).greaterThan(0);
  } catch {
    return false;
  }
}

/**
 * Computes the bank reconciliation step amount per bank account: within each account, takes
 * max(|openLineTotal|, |mismatchDifference|) so an unbooked line causing its own mismatch is not
 * double-counted, then sums across distinct accounts so independent open lines and mismatches on
 * different accounts are never dropped.
 */
export function bankReconciliationTotalByAccount(
  openByAccount: ReadonlyArray<{ bankAccount: string; total: string | null | undefined }>,
  checks: ReadonlyArray<{ bankAccount: string; matched: boolean; difference: string | null | undefined }>,
): string {
  const openMap = new Map<string, DecimalValue>();
  for (const row of openByAccount) {
    const amt = new Decimal(normalizeCloseDecimal(row.total)).abs();
    openMap.set(row.bankAccount, (openMap.get(row.bankAccount) ?? new Decimal(0)).plus(amt));
  }
  const diffMap = new Map<string, DecimalValue>();
  for (const check of checks) {
    if (check.matched) continue;
    const diff = new Decimal(normalizeCloseDecimal(check.difference)).abs();
    diffMap.set(check.bankAccount, (diffMap.get(check.bankAccount) ?? new Decimal(0)).plus(diff));
  }
  const accounts = new Set<string>([...openMap.keys(), ...diffMap.keys()]);
  let total = money('0');
  for (const account of accounts) {
    const open = openMap.get(account) ?? new Decimal(0);
    const diff = diffMap.get(account) ?? new Decimal(0);
    total = total.plus(money(Decimal.max(open, diff)));
  }
  return total.isZero() ? '0' : canonical(total);
}

export function paginateCloseAutopilotSteps(
  steps: readonly CloseAutopilotStep[],
  limit: number,
  offset: number,
): {
  steps: CloseAutopilotStep[];
  totalSteps: number;
  limit: number;
  offset: number;
  hasMore: boolean;
} {
  const safeLimit = Math.min(CLOSE_AUTOPILOT_STEPS_MAX, Math.max(1, Math.trunc(limit)));
  const safeOffset = Math.max(0, Math.trunc(offset));
  const slice = steps.slice(safeOffset, safeOffset + safeLimit);
  return {
    steps: slice,
    totalSteps: steps.length,
    limit: safeLimit,
    offset: safeOffset,
    hasMore: safeOffset + slice.length < steps.length,
  };
}

export function summarizeCloseAutopilotSteps(
  steps: readonly CloseAutopilotStep[],
  distinctPendingProposalCount?: number,
): CloseAutopilotSummary {
  let actionNeededCount = 0;
  let blockedCount = 0;
  let draftEligibleCount = 0;
  let totalOpenItems = 0;
  const amountInputs: string[] = [];
  const distinctPendingIds = new Set<string>();
  let fallbackPendingCount = 0;

  for (const step of steps) {
    if (step.status === 'action_needed') actionNeededCount += 1;
    if (step.status === 'blocked') blockedCount += 1;
    if (step.eligibleForDraft && step.status === 'action_needed') draftEligibleCount += 1;
    for (const id of step.pendingProposalIds) distinctPendingIds.add(id);
    if (step.pendingProposalIds.length === 0 && step.alreadyPreparedCount > 0) {
      fallbackPendingCount += step.alreadyPreparedCount;
    }
    if (step.status === 'action_needed' || step.status === 'blocked') {
      totalOpenItems += step.count;
      // Avoid double-counting lock_blockers or accrual_proposals summary amounts against actionable items.
      if (step.key !== 'lock_blockers' && step.key !== 'accrual_proposals') {
        amountInputs.push(step.totalAmount);
      }
    }
  }

  // Prefer server-computed SQL COUNT(DISTINCT id) when provided; otherwise deduplicate by proposal ID
  // so cross-dated proposals are counted distinctly without double-counting overlapping steps.
  const pendingApprovalCount =
    distinctPendingProposalCount !== undefined
      ? distinctPendingProposalCount
      : distinctPendingIds.size + fallbackPendingCount;

  return {
    actionNeededCount,
    blockedCount,
    draftEligibleCount,
    pendingApprovalCount,
    totalOpenItems,
    totalEstimatedAmount: sumDecimalAmounts(amountInputs),
  };
}

export interface BuildCloseAutopilotPreviewArgs {
  month: string;
  legalEntityId: string;
  regime: AccountingRegime;
  currency: string;
  periodLocked: boolean;
  yearClosed: boolean;
  lockedThrough: string | null;
  monthOver: boolean;
  canPrepare?: boolean;
  stepsByKey: Partial<Record<CloseAutopilotStepKey, CloseAutopilotStep>>;
  distinctPendingProposalCount?: number;
  limit?: number;
  offset?: number;
  packVersion?: string;
}

export function buildCloseAutopilotPreview(
  args: BuildCloseAutopilotPreviewArgs,
): FinanceCloseAutopilotPreviewResult {
  const version = args.packVersion ?? CLOSE_AUTOPILOT_PACK_VERSION;
  const ordered: CloseAutopilotStep[] = CLOSE_AUTOPILOT_STEP_KEYS.map((key) => {
    const existing = args.stepsByKey[key];
    if (existing) return existing;
    const vnOnlySkipped = isInternationalRegime(args.regime) && isVnOnlyCloseAutopilotStep(key);
    return {
      key,
      status: vnOnlySkipped ? 'not_applicable' : 'ready',
      count: 0,
      totalAmount: '0',
      currency: args.currency,
      accountCodes: accountCodesForCloseStep(args.regime, key),
      eligibleForDraft: false,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: vnOnlySkipped
        ? 'Not applicable under international accounting regime.'
        : 'No open items detected.',
    };
  });

  const summary = summarizeCloseAutopilotSteps(ordered, args.distinctPendingProposalCount);
  const page = paginateCloseAutopilotSteps(
    ordered,
    args.limit ?? CLOSE_AUTOPILOT_STEPS_MAX,
    args.offset ?? 0,
  );
  const readyToLock =
    !args.periodLocked &&
    !args.yearClosed &&
    args.monthOver &&
    summary.blockedCount === 0 &&
    summary.actionNeededCount === 0 &&
    summary.pendingApprovalCount === 0;

  return {
    packVersion: version,
    packKey: closeAutopilotPackKey(args.legalEntityId, args.month, version),
    month: args.month,
    legalEntityId: args.legalEntityId,
    regime: args.regime,
    currency: args.currency,
    periodLocked: args.periodLocked,
    yearClosed: args.yearClosed,
    lockedThrough: args.lockedThrough,
    monthOver: args.monthOver,
    totalSteps: page.totalSteps,
    limit: page.limit,
    offset: page.offset,
    hasMore: page.hasMore,
    readyToLock,
    canPrepare: args.canPrepare ?? false,
    summary,
    steps: page.steps,
  };
}
