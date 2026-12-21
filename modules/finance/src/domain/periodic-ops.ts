// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helper for the Unified Batch Periodic Operations Checklist (Wave 69b, Refs #8103).
// Computes estimated monthly depreciation (TK 214) and CCDC/prepaid allocation (TK 242) via decimal.js
// (never JS floats) and classifies the 4 periodic operations into done / action_needed / not_applicable.
import type { PeriodicOpsStep, PeriodicOpsStepStatus } from '@ludy/kernel-contract';
import { money, type Money } from '@ludy/l10n-vn';
import { firstOfMonth, monthAmount } from './depreciation.ts';
import { canonical } from './money.ts';

export interface PeriodicAssetInput {
  id: string;
  kind: 'fixed_asset' | 'prepaid_cost' | 'prepaid';
  cost: Money;
  startMonth: string;
  months: number;
  endedMonth: string | null;
  broughtForwardAmount?: Money | undefined;
  broughtForwardMonths?: number | undefined;
}

export interface PeriodicAssetTotals {
  fixedAssetCount: number;
  fixedAssetUnpostedCount: number;
  fixedAssetEstimatedAmount: Money | null;
  prepaidCount: number;
  prepaidUnpostedCount: number;
  prepaidEstimatedAmount: Money | null;
}

export interface BuildPeriodicChecklistInput {
  month: string;
  bookCurrency?: string | undefined;
  fixedAssets?: readonly PeriodicAssetInput[] | undefined;
  assetTotals?: PeriodicAssetTotals | undefined;
  postedAssetIds?: ReadonlySet<string> | undefined;
  depreciationPosted: boolean;
  depreciationPendingProposalId: string | null;
  recurringRulesTotal: number;
  recurringDueCount: number;
  recurringGeneratedCount: number;
  recurringGeneratableCount?: number | undefined;
  recurringDueEstimatedAmount?: Money | null | undefined;
  unmatchedBankLinesCount: number;
}

export interface BuildPeriodicChecklistResult {
  steps: PeriodicOpsStep[];
  doneCount: number;
  actionNeededCount: number;
  canRunBatch: boolean;
  canPrepareDepreciation: boolean;
  canGenerateRecurring: boolean;
  depreciationPendingProposalId: string | null;
}

export function buildPeriodicChecklist(input: BuildPeriodicChecklistInput): BuildPeriodicChecklistResult {
  let fixedAssetTotal: ReturnType<typeof money> | null = null;
  let fixedAssetCount = 0;
  let fixedAssetUnpostedCount = 0;

  let prepaidTotal: ReturnType<typeof money> | null = null;
  let prepaidCount = 0;
  let prepaidUnpostedCount = 0;

  if (input.assetTotals !== undefined) {
    fixedAssetCount = Math.max(0, input.assetTotals.fixedAssetCount);
    fixedAssetUnpostedCount = input.depreciationPosted
      ? 0
      : Math.min(fixedAssetCount, Math.max(0, input.assetTotals.fixedAssetUnpostedCount));
    fixedAssetTotal =
      fixedAssetCount > 0 && input.assetTotals.fixedAssetEstimatedAmount !== null
        ? money(input.assetTotals.fixedAssetEstimatedAmount)
        : null;

    prepaidCount = Math.max(0, input.assetTotals.prepaidCount);
    prepaidUnpostedCount = input.depreciationPosted
      ? 0
      : Math.min(prepaidCount, Math.max(0, input.assetTotals.prepaidUnpostedCount));
    prepaidTotal =
      prepaidCount > 0 && input.assetTotals.prepaidEstimatedAmount !== null
        ? money(input.assetTotals.prepaidEstimatedAmount)
        : null;
  } else {
    const monthStart = firstOfMonth(input.month);
    for (const asset of input.fixedAssets ?? []) {
      const amount = monthAmount(
        {
          cost: asset.cost,
          startMonth: firstOfMonth(asset.startMonth),
          months: asset.months,
          endedMonth: asset.endedMonth === null ? null : firstOfMonth(asset.endedMonth),
          ...(asset.broughtForwardAmount !== undefined ? { broughtForwardAmount: asset.broughtForwardAmount } : {}),
          ...(asset.broughtForwardMonths !== undefined ? { broughtForwardMonths: asset.broughtForwardMonths } : {}),
        },
        monthStart,
        input.bookCurrency ?? 'VND',
      );
      const dec = money(amount);
      if (dec.isZero()) continue;

      const alreadyPosted = input.depreciationPosted || (input.postedAssetIds?.has(asset.id) ?? false);
      if (asset.kind === 'fixed_asset') {
        fixedAssetTotal = (fixedAssetTotal ?? money('0')).plus(dec);
        fixedAssetCount += 1;
        if (!alreadyPosted) fixedAssetUnpostedCount += 1;
      } else {
        prepaidTotal = (prepaidTotal ?? money('0')).plus(dec);
        prepaidCount += 1;
        if (!alreadyPosted) prepaidUnpostedCount += 1;
      }
    }
  }

  const fixedStatus: PeriodicOpsStepStatus =
    fixedAssetCount === 0 ? 'not_applicable' : fixedAssetUnpostedCount === 0 ? 'done' : 'action_needed';
  const prepaidStatus: PeriodicOpsStepStatus =
    prepaidCount === 0 ? 'not_applicable' : prepaidUnpostedCount === 0 ? 'done' : 'action_needed';

  const recurringRulesTotal = Math.max(0, input.recurringRulesTotal);
  const recurringDueCount = Math.max(0, input.recurringDueCount);
  const recurringGeneratedCount = Math.max(0, input.recurringGeneratedCount);
  const recurringGeneratableCount = Math.max(0, input.recurringGeneratableCount ?? recurringDueCount);
  const recurringStatus: PeriodicOpsStepStatus =
    recurringRulesTotal === 0 ? 'not_applicable' : recurringDueCount === 0 ? 'done' : 'action_needed';
  const recurringEstimated =
    recurringStatus === 'action_needed' && input.recurringDueEstimatedAmount
      ? canonical(money(input.recurringDueEstimatedAmount))
      : null;

  const unmatchedBankLinesCount = Math.max(0, input.unmatchedBankLinesCount);
  const bankStatus: PeriodicOpsStepStatus = unmatchedBankLinesCount === 0 ? 'done' : 'action_needed';

  const steps: PeriodicOpsStep[] = [
    {
      key: 'depreciation_fixed_assets',
      status: fixedStatus,
      count: fixedStatus === 'action_needed' ? fixedAssetUnpostedCount : fixedAssetCount,
      estimatedAmount: fixedAssetCount > 0 && fixedAssetTotal !== null ? canonical(fixedAssetTotal) : null,
    },
    {
      key: 'allocation_prepaid_tools',
      status: prepaidStatus,
      count: prepaidStatus === 'action_needed' ? prepaidUnpostedCount : prepaidCount,
      estimatedAmount: prepaidCount > 0 && prepaidTotal !== null ? canonical(prepaidTotal) : null,
    },
    {
      key: 'recurring_expenses',
      status: recurringStatus,
      count: recurringStatus === 'action_needed' ? recurringDueCount : recurringGeneratedCount,
      estimatedAmount: recurringEstimated,
    },
    {
      key: 'bank_and_fx_review',
      status: bankStatus,
      count: unmatchedBankLinesCount,
      estimatedAmount: null,
    },
  ];

  const hasUnpostedDepreciation = fixedAssetUnpostedCount > 0 || prepaidUnpostedCount > 0;
  const canPrepareDepreciation = hasUnpostedDepreciation && input.depreciationPendingProposalId === null;
  const canGenerateRecurring = recurringGeneratableCount > 0;
  const canRunBatch = canPrepareDepreciation || canGenerateRecurring;

  const doneCount = steps.filter((s) => s.status === 'done').length;
  const actionNeededCount = steps.filter((s) => s.status === 'action_needed').length;

  return {
    steps,
    doneCount,
    actionNeededCount,
    canRunBatch,
    canPrepareDepreciation,
    canGenerateRecurring,
    depreciationPendingProposalId: input.depreciationPendingProposalId,
  };
}
