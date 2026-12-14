// SPDX-License-Identifier: AGPL-3.0-only
// Kernel AI adapter unit tests for Ly's in-screen tax-risk explanation drafter (issue #8646 RISK-3).
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type TaxRiskExplanationDraftFacts } from '@ludy/agent';
import type { TaxRiskFinding } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  TAX_RISK_EXPLANATION_DRAFT_KEEP_MS,
  buildTaxRiskExplanationDraftFacts,
  computeTaxRiskDirectionOfChange,
  draftTaxRiskExplanation,
  taxRiskExplanationDraftAi,
} from '../src/finance-tax-risk-explanation-draft-ai.ts';

const SAMPLE_FINDING: TaxRiskFinding = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_decree132_interest_cap',
  severity: 'high',
  hardBlocker: false,
  count: 1,
  amount: '150000000',
  findingKey: 'cit_deductibility_provisional:cit_decree132_interest_cap',
  explanationState: 'reopened',
  latestDisposition: 'explained',
  latestVersion: 1,
  latestRecordedAt: '2026-10-20T08:00:00.000Z',
  previousSnapshot: {
    code: 'cit_decree132_interest_cap',
    count: 1,
    amount: '100000000',
    metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
  },
  currentSnapshot: {
    code: 'cit_decree132_interest_cap',
    count: 1,
    amount: '150000000',
    metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
  },
};

describe('financeMonthEnd.draftExplanation AI adapter', () => {
  it('computes PII-free directionOfChange buckets without leaking amounts', () => {
    expect(
      computeTaxRiskDirectionOfChange({ ...SAMPLE_FINDING, explanationState: 'unexplained', previousSnapshot: null }),
    ).toBe('initial');
    expect(computeTaxRiskDirectionOfChange(SAMPLE_FINDING)).toBe('increased');
    expect(
      computeTaxRiskDirectionOfChange({
        ...SAMPLE_FINDING,
        amount: '50000000',
        currentSnapshot: { ...SAMPLE_FINDING.currentSnapshot!, amount: '50000000' },
      }),
    ).toBe('decreased');
    expect(
      computeTaxRiskDirectionOfChange({
        ...SAMPLE_FINDING,
        amount: '100000000',
        currentSnapshot: { ...SAMPLE_FINDING.currentSnapshot!, amount: '100000000' },
      }),
    ).toBe('unchanged');

    const facts = buildTaxRiskExplanationDraftFacts({ regime: 'tt133' }, SAMPLE_FINDING, 'vi');
    expect(facts).toEqual({
      findingCode: 'cit_decree132_interest_cap',
      pair: 'cit_deductibility_provisional',
      regime: 'tt133',
      severity: 'high',
      reopened: true,
      directionOfChange: 'increased',
      language: 'vi',
    });
    expect(JSON.stringify(facts)).not.toContain('150000000');
    expect(JSON.stringify(facts)).not.toContain('100000000');
  });

  it('returns deterministic fallback when AI is off', async () => {
    const ai = taxRiskExplanationDraftAi(null, new DraftBudget());
    const res = await draftTaxRiskExplanation(ai, 'org-1', 'user-1', { regime: 'tt133' }, SAMPLE_FINDING, 'vi');
    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(true);
    expect(res.draft).toContain('tự mở lại');
    expect(res.checklist.length).toBeGreaterThanOrEqual(2);
    expect(res.checklist.length).toBeLessThanOrEqual(4);
  });

  it('uses model output and serves 30-min cache on repeat calls within TTL', async () => {
    const captured: TaxRiskExplanationDraftFacts[] = [];
    const draftFn = vi.fn(async (facts: TaxRiskExplanationDraftFacts) => {
      captured.push(facts);
      return {
        kind: 'draft' as const,
        draft:
          'Gợi ý giải trình: Doanh nghiệp cần cập nhật bảng tính giới hạn chi phí lãi vay thuần theo quy định giao dịch liên kết.',
        checklist: [
          'Bảng tính giới hạn chi phí lãi vay thuần được trừ',
          'Hợp đồng vay và bảng kê chi phí lãi vay trong kỳ',
        ],
      };
    });

    let clock = 1_000_000;
    const ai = taxRiskExplanationDraftAi({ draftTaxRiskExplanation: draftFn }, new DraftBudget());
    const first = await draftTaxRiskExplanation(
      ai,
      'org-1',
      'user-1',
      { regime: 'tt99' },
      SAMPLE_FINDING,
      'vi',
      () => clock,
    );
    expect(first.ai).toBe('used');
    expect(first.fallback).toBe(false);
    expect(draftFn).toHaveBeenCalledTimes(1);
    expect(captured[0]?.directionOfChange).toBe('increased');

    clock += 10 * 60 * 1000;
    const second = await draftTaxRiskExplanation(
      ai,
      'org-1',
      'user-1',
      { regime: 'tt99' },
      SAMPLE_FINDING,
      'vi',
      () => clock,
    );
    expect(second.ai).toBe('used');
    expect(draftFn).toHaveBeenCalledTimes(1);

    clock += TAX_RISK_EXPLANATION_DRAFT_KEEP_MS;
    await draftTaxRiskExplanation(ai, 'org-1', 'user-1', { regime: 'tt99' }, SAMPLE_FINDING, 'vi', () => clock);
    expect(draftFn).toHaveBeenCalledTimes(2);
  });

  it('falls back cleanly on budget exhausted, refused output, and busy DraftBudget', async () => {
    const budgetAi = taxRiskExplanationDraftAi(
      {
        draftTaxRiskExplanation: async () => {
          throw new AiBudgetExhaustedError('module', null);
        },
      },
      new DraftBudget(),
    );
    const budgetRes = await draftTaxRiskExplanation(
      budgetAi,
      'org-1',
      'user-1',
      { regime: 'tt133' },
      SAMPLE_FINDING,
      'en',
    );
    expect(budgetRes.ai).toBe('budget');
    expect(budgetRes.fallback).toBe(true);
    expect(budgetRes.draft).toContain('reopened');

    const refusedAi = taxRiskExplanationDraftAi(
      { draftTaxRiskExplanation: async () => ({ kind: 'none', code: 'DIGIT' }) },
      new DraftBudget(),
    );
    const refusedRes = await draftTaxRiskExplanation(
      refusedAi,
      'org-1',
      'user-1',
      { regime: 'tt133' },
      SAMPLE_FINDING,
      'vi',
    );
    expect(refusedRes.ai).toBe('failed');
    expect(refusedRes.fallback).toBe(true);

    const busyBudget = new DraftBudget({ perOrgPerMinute: 1, perUserPerMinute: 1 });
    const hold = busyBudget.take('org-1', 'user-1');
    expect(hold.allowed).toBe(true);
    const busyAi = taxRiskExplanationDraftAi(
      { draftTaxRiskExplanation: async () => ({ kind: 'none', code: 'EMPTY' }) },
      busyBudget,
    );
    const busyRes = await draftTaxRiskExplanation(
      busyAi,
      'org-1',
      'user-1',
      { regime: 'tt133' },
      SAMPLE_FINDING,
      'vi',
    );
    expect(busyRes.ai).toBe('busy');
    expect(busyRes.fallback).toBe(true);
    if (hold.allowed) hold.release();
  });
});
