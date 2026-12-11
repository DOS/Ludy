// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain helper for the Accounting Workbench summary (Wave 69a, Issue #8102).
// Normalizes non-negative integer counts and derives the periodic-ready total
// (active fixed assets + active prepaid costs + active recurring expense rules).

export interface WorkbenchCountsInput {
  pendingPurchaseCount: number;
  pendingSaleCount: number;
  activeAssetsCount: number;
  activePrepaidCount: number;
  dueRecurringRulesCount: number;
  unmatchedBankLinesCount: number;
}

export interface WorkbenchSummary {
  pendingPurchaseCount: number;
  pendingSaleCount: number;
  activeAssetsCount: number;
  activePrepaidCount: number;
  dueRecurringRulesCount: number;
  unmatchedBankLinesCount: number;
  periodicReadyCount: number;
}

function normalizeNonNegativeInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

export function buildWorkbenchSummary(counts: Partial<WorkbenchCountsInput>): WorkbenchSummary {
  const pendingPurchaseCount = normalizeNonNegativeInt(counts.pendingPurchaseCount);
  const pendingSaleCount = normalizeNonNegativeInt(counts.pendingSaleCount);
  const activeAssetsCount = normalizeNonNegativeInt(counts.activeAssetsCount);
  const activePrepaidCount = normalizeNonNegativeInt(counts.activePrepaidCount);
  const dueRecurringRulesCount = normalizeNonNegativeInt(counts.dueRecurringRulesCount);
  const unmatchedBankLinesCount = normalizeNonNegativeInt(counts.unmatchedBankLinesCount);
  const periodicReadyCount = activeAssetsCount + activePrepaidCount + dueRecurringRulesCount;

  return {
    pendingPurchaseCount,
    pendingSaleCount,
    activeAssetsCount,
    activePrepaidCount,
    dueRecurringRulesCount,
    unmatchedBankLinesCount,
    periodicReadyCount,
  };
}
