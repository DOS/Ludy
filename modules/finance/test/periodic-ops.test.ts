// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { zFinancePeriodicChecklist } from '@ludy/kernel-contract';
import { buildPeriodicChecklist } from '../src/domain/periodic-ops.ts';

describe('buildPeriodicChecklist (Wave 69b)', () => {
  it('marks empty assets/recurring as not_applicable and clean bank as done', () => {
    const res = buildPeriodicChecklist({
      month: '2026-10',
      fixedAssets: [],
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(res.steps).toEqual([
      { key: 'depreciation_fixed_assets', status: 'not_applicable', count: 0, estimatedAmount: null },
      { key: 'allocation_prepaid_tools', status: 'not_applicable', count: 0, estimatedAmount: null },
      { key: 'recurring_expenses', status: 'not_applicable', count: 0, estimatedAmount: null },
      { key: 'bank_and_fx_review', status: 'done', count: 0, estimatedAmount: null },
    ]);
    expect(res.doneCount).toBe(1);
    expect(res.actionNeededCount).toBe(0);
    expect(res.canPrepareDepreciation).toBe(false);
    expect(res.canGenerateRecurring).toBe(false);
    expect(res.canRunBatch).toBe(false);
  });

  it('computes exact decimal.js monthly depreciation (TK 214) and prepaid allocation (TK 242) including last-month remainder', () => {
    const res = buildPeriodicChecklist({
      month: '2026-10',
      fixedAssets: [
        // 10,000,000 / 3 = 3,333,333 for months 0 and 1, 3,333,334 for month 2 (2026-10)
        {
          id: 'fa-1',
          kind: 'fixed_asset',
          cost: '10000000',
          startMonth: '2026-08-01',
          months: 3,
          endedMonth: null,
        },
        // 36,000,000 / 36 = 1,000,000 per month
        {
          id: 'fa-2',
          kind: 'fixed_asset',
          cost: '36000000',
          startMonth: '2026-01-01',
          months: 36,
          endedMonth: null,
        },
        // Ended before 2026-10 -> excluded
        {
          id: 'fa-ended',
          kind: 'fixed_asset',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          endedMonth: '2026-09-01',
        },
        // Prepaid / CCDC: 6,000,000 / 12 = 500,000 per month
        {
          id: 'ccdc-1',
          kind: 'prepaid_cost',
          cost: '6000000',
          startMonth: '2026-05-01',
          months: 12,
          endedMonth: null,
        },
        // Starts after 2026-10 -> excluded
        {
          id: 'ccdc-future',
          kind: 'prepaid_cost',
          cost: '2400000',
          startMonth: '2026-11-01',
          months: 12,
          endedMonth: null,
        },
      ],
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 3,
      recurringDueCount: 2,
      recurringGeneratedCount: 1,
      recurringDueEstimatedAmount: '15000000',
      unmatchedBankLinesCount: 4,
    });

    expect(res.steps).toEqual([
      { key: 'depreciation_fixed_assets', status: 'action_needed', count: 2, estimatedAmount: '4333334' },
      { key: 'allocation_prepaid_tools', status: 'action_needed', count: 1, estimatedAmount: '500000' },
      { key: 'recurring_expenses', status: 'action_needed', count: 2, estimatedAmount: '15000000' },
      { key: 'bank_and_fx_review', status: 'action_needed', count: 4, estimatedAmount: null },
    ]);
    expect(res.doneCount).toBe(0);
    expect(res.actionNeededCount).toBe(4);
    expect(res.canPrepareDepreciation).toBe(true);
    expect(res.canGenerateRecurring).toBe(true);
    expect(res.canRunBatch).toBe(true);
  });

  it('disables duplicate depreciation preparation when a pending proposal already exists', () => {
    const proposalId = '11111111-1111-4111-8111-111111111111';
    const res = buildPeriodicChecklist({
      month: '2026-10',
      fixedAssets: [
        {
          id: 'fa-1',
          kind: 'fixed_asset',
          cost: '24000000',
          startMonth: '2026-01-01',
          months: 24,
          endedMonth: null,
        },
      ],
      depreciationPosted: false,
      depreciationPendingProposalId: proposalId,
      recurringRulesTotal: 1,
      recurringDueCount: 1,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(res.steps[0]?.status).toBe('action_needed');
    expect(res.canPrepareDepreciation).toBe(false);
    expect(res.canGenerateRecurring).toBe(true);
    expect(res.canRunBatch).toBe(true);
    expect(res.depreciationPendingProposalId).toBe(proposalId);
  });

  it('marks depreciation steps done when depreciationPosted or postedAssetIds cover due assets', () => {
    const res = buildPeriodicChecklist({
      month: '2026-10',
      fixedAssets: [
        {
          id: 'fa-1',
          kind: 'fixed_asset',
          cost: '12000000',
          startMonth: '2026-01-01',
          months: 12,
          endedMonth: null,
        },
        {
          id: 'ccdc-1',
          kind: 'prepaid',
          cost: '6000000',
          startMonth: '2026-01-01',
          months: 12,
          endedMonth: null,
        },
      ],
      postedAssetIds: new Set(['fa-1', 'ccdc-1']),
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 2,
      recurringDueCount: 0,
      recurringGeneratedCount: 2,
      unmatchedBankLinesCount: 3,
    });

    expect(res.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'done',
      count: 1,
      estimatedAmount: '1000000',
    });
    expect(res.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'done',
      count: 1,
      estimatedAmount: '500000',
    });
    expect(res.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'done',
      count: 2,
      estimatedAmount: null,
    });
    expect(res.steps[3]).toEqual({
      key: 'bank_and_fx_review',
      status: 'action_needed',
      count: 3,
      estimatedAmount: null,
    });
    expect(res.doneCount).toBe(3);
    expect(res.actionNeededCount).toBe(1);
    expect(res.canPrepareDepreciation).toBe(false);
    expect(res.canGenerateRecurring).toBe(false);
    expect(res.canRunBatch).toBe(false);
  });

  it('keeps recurring expenses action_needed while pending approval but disables duplicate generation', () => {
    const res = buildPeriodicChecklist({
      month: '2026-10',
      fixedAssets: [],
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 2,
      recurringDueCount: 1,
      recurringGeneratedCount: 1,
      recurringGeneratableCount: 0,
      recurringDueEstimatedAmount: '15000000',
      unmatchedBankLinesCount: 0,
    });

    expect(res.steps[2]).toEqual({
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 1,
      estimatedAmount: '15000000',
    });
    expect(res.canGenerateRecurring).toBe(false);
    expect(res.canRunBatch).toBe(false);
  });

  it('builds exact steps from pre-aggregated assetTotals above the former 500-asset cap (#8258)', () => {
    const res = buildPeriodicChecklist({
      month: '2026-10',
      assetTotals: {
        fixedAssetCount: 550,
        fixedAssetUnpostedCount: 50,
        fixedAssetEstimatedAmount: '550000000.0000',
        prepaidCount: 12,
        prepaidUnpostedCount: 0,
        prepaidEstimatedAmount: '6000000.0000',
      },
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(res.steps).toEqual([
      { key: 'depreciation_fixed_assets', status: 'action_needed', count: 50, estimatedAmount: '550000000' },
      { key: 'allocation_prepaid_tools', status: 'done', count: 12, estimatedAmount: '6000000' },
      { key: 'recurring_expenses', status: 'not_applicable', count: 0, estimatedAmount: null },
      { key: 'bank_and_fx_review', status: 'done', count: 0, estimatedAmount: null },
    ]);
    expect(res.doneCount).toBe(2);
    expect(res.actionNeededCount).toBe(1);
    expect(res.canPrepareDepreciation).toBe(true);
    expect(res.canRunBatch).toBe(true);
  });

  it('marks assetTotals done when all >500 assets are posted and clamps out-of-range counts', () => {
    const doneRes = buildPeriodicChecklist({
      month: '2026-10',
      assetTotals: {
        fixedAssetCount: 620,
        fixedAssetUnpostedCount: 0,
        fixedAssetEstimatedAmount: '620000000.5000',
        prepaidCount: 0,
        prepaidUnpostedCount: 0,
        prepaidEstimatedAmount: null,
      },
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(doneRes.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'done',
      count: 620,
      estimatedAmount: '620000000.5',
    });
    expect(doneRes.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'not_applicable',
      count: 0,
      estimatedAmount: null,
    });
    expect(doneRes.canPrepareDepreciation).toBe(false);

    const clampedUnposted = buildPeriodicChecklist({
      month: '2026-10',
      assetTotals: {
        fixedAssetCount: 3,
        fixedAssetUnpostedCount: 9,
        fixedAssetEstimatedAmount: null,
        prepaidCount: 2,
        prepaidUnpostedCount: 5,
        prepaidEstimatedAmount: '1000000',
      },
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(clampedUnposted.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'action_needed',
      count: 3,
      estimatedAmount: null,
    });
    expect(clampedUnposted.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'action_needed',
      count: 2,
      estimatedAmount: '1000000',
    });
    expect(clampedUnposted.canPrepareDepreciation).toBe(true);

    const postedOverride = buildPeriodicChecklist({
      month: '2026-10',
      assetTotals: {
        fixedAssetCount: 3,
        fixedAssetUnpostedCount: 2,
        fixedAssetEstimatedAmount: null,
        prepaidCount: 2,
        prepaidUnpostedCount: 2,
        prepaidEstimatedAmount: '1000000',
      },
      depreciationPosted: true,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    expect(postedOverride.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'done',
      count: 3,
      estimatedAmount: null,
    });
    expect(postedOverride.steps[1]).toEqual({
      key: 'allocation_prepaid_tools',
      status: 'done',
      count: 2,
      estimatedAmount: '1000000',
    });
    expect(postedOverride.canPrepareDepreciation).toBe(false);
  });

  it('parses aggregate estimatedAmount exceeding 16 integer digits through zFinancePeriodicChecklist (#8258)', () => {
    const summary = buildPeriodicChecklist({
      month: '2026-10',
      assetTotals: {
        fixedAssetCount: 1000,
        fixedAssetUnpostedCount: 1000,
        fixedAssetEstimatedAmount: '10000000000000000.0000',
        prepaidCount: 0,
        prepaidUnpostedCount: 0,
        prepaidEstimatedAmount: null,
      },
      depreciationPosted: false,
      depreciationPendingProposalId: null,
      recurringRulesTotal: 0,
      recurringDueCount: 0,
      recurringGeneratedCount: 0,
      unmatchedBankLinesCount: 0,
    });

    const parsed = zFinancePeriodicChecklist.parse({
      month: '2026-10',
      legalEntityId: '11111111-1111-4111-8111-111111111111',
      ...summary,
    });
    expect(parsed.steps[0]).toEqual({
      key: 'depreciation_fixed_assets',
      status: 'action_needed',
      count: 1000,
      estimatedAmount: '10000000000000000',
    });
  });
});
