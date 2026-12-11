// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Accounting Workbench pure summary builder (Wave 69a, Issue #8102).
import { describe, expect, it } from 'vitest';
import { buildWorkbenchSummary } from '../src/domain/workbench.ts';

describe('buildWorkbenchSummary (#8102)', () => {
  it('returns all zeros for empty input', () => {
    expect(buildWorkbenchSummary({})).toEqual({
      pendingPurchaseCount: 0,
      pendingSaleCount: 0,
      activeAssetsCount: 0,
      activePrepaidCount: 0,
      dueRecurringRulesCount: 0,
      unmatchedBankLinesCount: 0,
      periodicReadyCount: 0,
    });
  });

  it('computes periodicReadyCount as assets + prepaid + recurring rules', () => {
    expect(
      buildWorkbenchSummary({
        pendingPurchaseCount: 4,
        pendingSaleCount: 2,
        activeAssetsCount: 3,
        activePrepaidCount: 5,
        dueRecurringRulesCount: 7,
        unmatchedBankLinesCount: 9,
      }),
    ).toEqual({
      pendingPurchaseCount: 4,
      pendingSaleCount: 2,
      activeAssetsCount: 3,
      activePrepaidCount: 5,
      dueRecurringRulesCount: 7,
      unmatchedBankLinesCount: 9,
      periodicReadyCount: 15,
    });
  });

  it('normalizes negative, fractional, NaN, and Infinity values safely', () => {
    expect(
      buildWorkbenchSummary({
        pendingPurchaseCount: -3,
        pendingSaleCount: 2.9,
        activeAssetsCount: Number.NaN,
        activePrepaidCount: Number.POSITIVE_INFINITY,
        dueRecurringRulesCount: 4.4,
        unmatchedBankLinesCount: -0.5,
      }),
    ).toEqual({
      pendingPurchaseCount: 0,
      pendingSaleCount: 2,
      activeAssetsCount: 0,
      activePrepaidCount: 0,
      dueRecurringRulesCount: 4,
      unmatchedBankLinesCount: 0,
      periodicReadyCount: 4,
    });
  });
});
