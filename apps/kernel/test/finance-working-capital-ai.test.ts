// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel Ly Working Capital AI wrapper (Wave 7C-2A, issue #10960):
// verifies strict zero-PII fact extraction, deterministic AI-off fallback,
// org+entity-scoped bounded cache isolation, and budget/refusal fallbacks.
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError, type WorkingCapitalCommentaryFacts } from '@ludy/agent';
import type { WorkingCapitalWorkbench } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  buildWorkingCapitalCommentaryFacts,
  explainWorkingCapital,
  workingCapitalCommentaryAi,
} from '../src/finance-working-capital-ai.ts';

const SAMPLE_WORKBENCH: WorkingCapitalWorkbench = {
  period: '2026-07',
  from: '2026-07-01',
  to: '2026-07-31',
  flowTo: '2026-07-31',
  asOf: '2026-07-31',
  legalEntityId: '11111111-1111-4111-8111-111111111111',
  regime: 'tt133',
  arAging: {
    buckets: {
      not_due: '80000000',
      overdue_1_30: '20000000',
      overdue_31_60: '30000000',
      overdue_61_90: '10000000',
      overdue_over_90: '10000000',
    },
    bucketSharesPct: {
      not_due: '53.33',
      overdue_1_30: '13.33',
      overdue_31_60: '20.00',
      overdue_61_90: '6.67',
      overdue_over_90: '6.67',
    },
    undated: '0',
    advances: '5000000',
    datedTotal: '150000000',
    totalOpen: '150000000',
    overdueTotal: '70000000',
    overdueOver30Total: '50000000',
    overdueSharePct: '46.67',
    overdueOver30SharePct: '33.33',
    openPartyCount: 3,
    overduePartyCount: 2,
    estimatedDueDates: false,
    truncated: false,
  },
  apAging: {
    buckets: {
      not_due: '45000000',
      overdue_1_30: '15000000',
      overdue_31_60: '0',
      overdue_61_90: '0',
      overdue_over_90: '0',
    },
    bucketSharesPct: {
      not_due: '75.00',
      overdue_1_30: '25.00',
      overdue_31_60: '0.00',
      overdue_61_90: '0.00',
      overdue_over_90: '0.00',
    },
    undated: '0',
    advances: '0',
    datedTotal: '60000000',
    totalOpen: '60000000',
    overdueTotal: '15000000',
    overdueOver30Total: '0',
    overdueSharePct: '25.00',
    overdueOver30SharePct: '0.00',
    openPartyCount: 2,
    overduePartyCount: 1,
    estimatedDueDates: false,
    truncated: false,
  },
  ratios: {
    periodDays: 31,
    closingAr: '150000000',
    closingAp: '60000000',
    closingInventory: '25000000',
    netArMinusAp: '90000000',
    periodRevenue: '100000000',
    periodCogs: '75000000',
    periodPurchases: '70000000',
    dpoDenominator: '75000000',
    dpoDenominatorSource: 'cogs',
    dsoDays: '46.5',
    dpoDays: '24.8',
    dioDays: '10.3',
    netWorkingCapitalGapDays: '21.7',
    cashConversionCycleDays: '32.0',
    cccIncludesInventory: true,
  },
  concentration: {
    customerAr: {
      totalAmount: '150000000',
      partyCount: 3,
      topParties: [
        {
          partyId: '22222222-2222-4222-8222-222222222221',
          partyName: 'Cong ty Bi Mat MST 0312345678',
          amount: '90000000',
          sharePct: '60.00',
          highSingleParty: true,
        },
      ],
      top1SharePct: '60.00',
      top3SharePct: '100.00',
      highSingleParty: true,
      highTop3: true,
      highConcentration: true,
      flagReason: 'both',
    },
    customerRevenue: {
      totalAmount: '100000000',
      partyCount: 3,
      topParties: [
        {
          partyId: '22222222-2222-4222-8222-222222222221',
          partyName: 'Cong ty Bi Mat MST 0312345678',
          amount: '45000000',
          sharePct: '45.00',
          highSingleParty: false,
        },
      ],
      top1SharePct: '45.00',
      top3SharePct: '90.00',
      highSingleParty: false,
      highTop3: true,
      highConcentration: true,
      flagReason: 'top3_75pct',
    },
    supplierAp: {
      totalAmount: '60000000',
      partyCount: 2,
      topParties: [
        {
          partyId: '33333333-3333-4333-8333-333333333331',
          partyName: 'NCC Secret 0909123456 secret@vendor.example.com',
          amount: '40000000',
          sharePct: '66.67',
          highSingleParty: true,
        },
      ],
      top1SharePct: '66.67',
      top3SharePct: '100.00',
      highSingleParty: true,
      highTop3: true,
      highConcentration: true,
      flagReason: 'both',
    },
    anyHighConcentration: true,
  },
  watchlist: [
    {
      partyId: '22222222-2222-4222-8222-222222222221',
      partyName: 'Cong ty Bi Mat MST 0312345678',
      totalOpenAr: '90000000',
      overdueTotal: '50000000',
      overdueOver30Total: '40000000',
      maxDaysOverdue: 95,
      overdueRatioPct: '55.56',
      periodRevenue: '45000000',
      periodCogs: '42000000',
      grossProfit: '3000000',
      grossMarginPct: '6.67',
      marginStatus: 'thin',
      hasMarginPressure: true,
      riskLevel: 'critical',
      reasons: ['overdue_over_30d', 'high_overdue_ratio', 'thin_margin'],
    },
  ],
  watchlistSummary: {
    totalCount: 1,
    returnedCount: 1,
    truncated: false,
    totalOverdueVnd: '50000000',
    marginPressureCount: 1,
    criticalCount: 1,
  },
  topSlowPayingCustomers: [],
  topUpcomingSupplierPayables: [],
  truncated: false,
};

describe('finance-working-capital-ai (#10960)', () => {
  it('strips all party names, MSTs, emails, phone numbers, and party UUIDs from LLM facts', () => {
    const facts = buildWorkingCapitalCommentaryFacts(SAMPLE_WORKBENCH, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Cong ty Bi Mat');
    expect(serialized).not.toContain('0312345678');
    expect(serialized).not.toContain('NCC Secret');
    expect(serialized).not.toContain('0909123456');
    expect(serialized).not.toContain('secret@vendor.example.com');
    expect(serialized).not.toContain('22222222-2222-4222-8222-222222222221');
    expect(serialized).not.toContain('33333333-3333-4333-8333-333333333331');
    expect(serialized).not.toContain(SAMPLE_WORKBENCH.legalEntityId);
    expect(facts.arTotalOpenVnd).toBe('150000000');
    expect(facts.dsoDays).toBe('46.5');
    expect(facts.dpoDays).toBe('24.8');
    expect(facts.netWorkingCapitalGapDays).toBe('21.7');
    expect(facts.customerArTop3SharePct).toBe('100.00');
    expect(facts.watchlistCount).toBe(1);
    expect(facts.watchlistOverdueVnd).toBe('50000000');
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = workingCapitalCommentaryAi(null, new DraftBudget());
    const out = await explainWorkingCapital(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi');
    expect(out.ai).toBe('off');
    expect(out.fallback).toBe(true);
    expect(out.summary).toContain('150.000.000');
    expect(out.summary).toContain('46.5');
  });

  it('caches per (orgId, legalEntityId, language, digest) and isolates across entities and orgs', async () => {
    const received: WorkingCapitalCommentaryFacts[] = [];
    const ai = workingCapitalCommentaryAi(
      {
        workingCapitalCommentary: async (facts) => {
          received.push(facts);
          return {
            kind: 'summary',
            summary:
              'Kỳ 2026-07, cần rà soát phải thu mở 150.000.000 VND với DSO 46.5 ngày và 1 khách hàng cảnh báo tín dụng (50.000.000 VND).',
          };
        },
      },
      new DraftBudget(),
    );

    const first = await explainWorkingCapital(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 1000);
    const cached = await explainWorkingCapital(ai, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 2000);
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(cached).toEqual(first);
    expect(received).toHaveLength(1);

    // Different legal entity must NOT reuse cached entry
    const entity2 = { ...SAMPLE_WORKBENCH, legalEntityId: '99999999-9999-4999-8999-999999999999' };
    await explainWorkingCapital(ai, 'org-1', 'user-1', entity2, 'vi', () => 3000);
    expect(received).toHaveLength(2);

    // Different org must NOT reuse cached entry
    await explainWorkingCapital(ai, 'org-2', 'user-1', SAMPLE_WORKBENCH, 'vi', () => 4000);
    expect(received).toHaveLength(3);
  });

  it('falls back deterministically on AiBudgetExhaustedError and refused output', async () => {
    const cappedAi = workingCapitalCommentaryAi(
      {
        workingCapitalCommentary: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const cappedOut = await explainWorkingCapital(cappedAi, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'en');
    expect(cappedOut.ai).toBe('budget');
    expect(cappedOut.fallback).toBe(true);
    expect(cappedOut.summary).toContain('150.000.000');

    const refusedAi = workingCapitalCommentaryAi(
      {
        workingCapitalCommentary: async () => ({ kind: 'none', code: 'PROMISE' }),
      },
      new DraftBudget(),
    );
    const refusedOut = await explainWorkingCapital(refusedAi, 'org-1', 'user-1', SAMPLE_WORKBENCH, 'vi');
    expect(refusedOut.ai).toBe('failed');
    expect(refusedOut.fallback).toBe(true);
    expect(refusedOut.summary).toContain('150.000.000');
  });
});
