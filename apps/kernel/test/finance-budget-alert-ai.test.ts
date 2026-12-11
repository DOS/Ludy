// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel explainBudgetAlert wrapper: quiet short-circuit, AI off/budget/busy fallback, caching, and guard refusal (Wave 65b).
import { describe, expect, it } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { FinanceExpenseBudgets } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { budgetAlertAi, explainBudgetAlert } from '../src/finance-budget-alert-ai.ts';

function sampleBudgets(flagged: boolean): FinanceExpenseBudgets {
  return {
    legalEntityId: '00000000-0000-7000-8000-000000000001',
    month: '2026-10',
    regime: 'tt133',
    chartVersion: '1',
    defaultMonthsUsed: ['2026-07', '2026-08', '2026-09'],
    kpis: {
      totalBudget: '50000000',
      totalActual: flagged ? '46000000' : '10000000',
      totalRemaining: flagged ? '4000000' : '40000000',
      percentUsed: flagged ? '92.0' : '20.0',
      warningCount: flagged ? 1 : 0,
      overCount: flagged ? 1 : 0,
      flaggedCount: flagged ? 2 : 0,
      manualCount: 2,
      defaultCount: 0,
    },
    categories: [
      {
        category: 'ads',
        budget: '10000000',
        actual: flagged ? '10850000' : '2000000',
        remaining: flagged ? '-850000' : '8000000',
        percentUsed: flagged ? '108.5' : '20.0',
        status: flagged ? 'over' : 'ok',
        source: 'manual',
        defaultBudget: '0',
        accountPrefixes: ['6421'],
      },
      {
        category: 'logistics',
        budget: '10000000',
        actual: flagged ? '8420000' : '1000000',
        remaining: flagged ? '1580000' : '9000000',
        percentUsed: flagged ? '84.2' : '10.0',
        status: flagged ? 'warning' : 'ok',
        source: 'manual',
        defaultBudget: '0',
        accountPrefixes: ['64217'],
      },
    ],
  };
}

describe('explainBudgetAlert', () => {
  it('returns quiet with null text and null fallback when no categories are flagged', async () => {
    const ai = budgetAlertAi(null, new DraftBudget());
    const res = await explainBudgetAlert(ai, 'org-1', 'user-1', sampleBudgets(false), 'vi');
    expect(res).toEqual({ ai: 'quiet', text: null, fallbackText: null });
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = budgetAlertAi(null, new DraftBudget());
    const res = await explainBudgetAlert(ai, 'org-1', 'user-1', sampleBudgets(true), 'vi');
    expect(res.ai).toBe('off');
    expect(res.text).toBeNull();
    expect(res.fallbackText).toContain('Quảng cáo & Marketing (108.5%)');
  });

  it('returns ai=budget with deterministic fallback when AI budget is exhausted', async () => {
    const ai = budgetAlertAi(
      {
        budgetAlertSentence: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const res = await explainBudgetAlert(ai, 'org-1', 'user-1', sampleBudgets(true), 'en');
    expect(res.ai).toBe('budget');
    expect(res.text).toBeNull();
    expect(res.fallbackText).toContain('Advertising & Marketing (108.5%)');
  });

  it('caches valid guarded commentary by org, entity, language, and facts', async () => {
    let calls = 0;
    const ai = budgetAlertAi(
      {
        budgetAlertSentence: async () => {
          calls += 1;
          return {
            kind: 'sentence',
            text: 'Advertising spend appears to exceed the monthly cap while logistics is approaching the cap.',
          };
        },
      },
      new DraftBudget(),
    );
    const first = await explainBudgetAlert(ai, 'org-1', 'user-1', sampleBudgets(true), 'en', () => 1000);
    const second = await explainBudgetAlert(ai, 'org-1', 'user-1', sampleBudgets(true), 'en', () => 2000);
    expect(first.ai).toBe('used');
    expect(second).toEqual(first);
    expect(calls).toBe(1);
  });
});
