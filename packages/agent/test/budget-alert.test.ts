// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's finance.budget_alert prompt, deterministic fallback, and output guard (Wave 65b; Refs #7892).
import { describe, expect, it } from 'vitest';
import {
  InboxReader,
  budgetAlertFactsText,
  budgetAlertFallbackText,
  budgetAlertInstructions,
  budgetAlertPrompt,
  budgetAlertQuiet,
  checkBudgetAlertSentence,
  type AiConfig,
  type BudgetAlertFacts,
} from '../src/index.ts';

const STUB_CONFIG: AiConfig = { baseURL: 'http://127.0.0.1:1/v1', apiKey: null, model: 'stub', maxRetries: 0 };

const FACTS_VI: BudgetAlertFacts = {
  language: 'vi',
  month: '2026-10',
  regime: 'tt133',
  totalBudget: '50000000',
  totalActual: '46000000',
  flaggedCategories: [
    { category: 'ads', status: 'over', percentUsed: '108.5', remaining: '-850000' },
    { category: 'logistics', status: 'warning', percentUsed: '84.2', remaining: '1580000' },
  ],
};

const FACTS_EN: BudgetAlertFacts = { ...FACTS_VI, language: 'en' };
const QUIET_FACTS: BudgetAlertFacts = { ...FACTS_VI, flaggedCategories: [] };

describe('budget-alert helpers and output guard', () => {
  it('short-circuits quietly when no category is flagged', () => {
    expect(budgetAlertQuiet(QUIET_FACTS)).toBe(true);
    expect(budgetAlertFallbackText(QUIET_FACTS)).toBeNull();
    expect(checkBudgetAlertSentence(QUIET_FACTS, { sentence: 'Có dấu hiệu vượt hạn mức.' })).toEqual({
      kind: 'none',
      code: 'QUIET',
    });
  });

  it('produces 100% deterministic fallback text in VI and EN', () => {
    const viFallback = budgetAlertFallbackText(FACTS_VI);
    expect(viFallback).toContain('2 nhóm chi phí');
    expect(viFallback).toContain('Quảng cáo & Marketing (108.5%)');
    expect(viFallback).toContain('Vận chuyển & giao hàng (84.2%)');

    const enFallback = budgetAlertFallbackText(FACTS_EN);
    expect(enFallback).toContain('2 categories');
    expect(enFallback).toContain('Advertising & Marketing (108.5%)');
    expect(enFallback).toContain('Logistics & Delivery (84.2%)');
    expect(enFallback).toContain('at or above 80%');
  });

  it('uses per-category warningPct in deterministic fallback and prompt facts', () => {
    const singleCustomVi: BudgetAlertFacts = {
      ...FACTS_VI,
      flaggedCategories: [{ category: 'ads', status: 'warning', percentUsed: '67.5', remaining: '3250000', warningPct: 65 }],
    };
    const singleCustomEn: BudgetAlertFacts = { ...singleCustomVi, language: 'en' };
    expect(budgetAlertFallbackText(singleCustomVi)).toContain('chạm từ 65% ngân sách tháng');
    expect(budgetAlertFallbackText(singleCustomVi)).toContain('Quảng cáo & Marketing (67.5%)');
    expect(budgetAlertFallbackText(singleCustomEn)).toContain('at or above 65% of monthly budget');
    expect(budgetAlertFactsText(singleCustomVi)).toContain('tiệm cận hạn mức (>= 65%)');
    expect(budgetAlertFactsText(singleCustomEn)).toContain('approaching cap (>= 65%)');

    const mixedVi: BudgetAlertFacts = {
      ...FACTS_VI,
      flaggedCategories: [
        { category: 'ads', status: 'warning', percentUsed: '62.0', remaining: '3800000', warningPct: 60 },
        { category: 'logistics', status: 'warning', percentUsed: '91.0', remaining: '900000', warningPct: 90 },
        { category: 'rent', status: 'over', percentUsed: null, remaining: '-500000', warningPct: 80 },
      ],
    };
    const mixedEn: BudgetAlertFacts = { ...mixedVi, language: 'en' };
    const mixedViText = budgetAlertFallbackText(mixedVi);
    expect(mixedViText).toContain('chạm ngưỡng cảnh báo ngân sách tháng');
    expect(mixedViText).toContain('Quảng cáo & Marketing (62.0%, ngưỡng 60%)');
    expect(mixedViText).toContain('Vận chuyển & giao hàng (91.0%, ngưỡng 90%)');
    expect(mixedViText).toContain('Mặt bằng & thuê văn phòng (chưa đặt hạn mức)');
    expect(mixedViText).not.toContain('80%');

    const mixedEnText = budgetAlertFallbackText(mixedEn);
    expect(mixedEnText).toContain('reached monthly budget warning threshold');
    expect(mixedEnText).toContain('Advertising & Marketing (62.0%, threshold 60%)');
    expect(mixedEnText).toContain('Logistics & Delivery (91.0%, threshold 90%)');
    expect(mixedEnText).toContain('Rent & Premises (no cap set)');
    expect(mixedEnText).not.toContain('80%');

    expect(budgetAlertFactsText(mixedEn)).toContain('approaching cap (>= 60%)');
    expect(budgetAlertFactsText(mixedEn)).toContain('approaching cap (>= 90%)');
  });

  it('builds aggregate-only facts text and instructions without PII', () => {
    const text = budgetAlertFactsText(FACTS_VI);
    expect(text).toContain('2026-10');
    expect(text).toContain('TT133');
    expect(text).toContain('Quảng cáo & Marketing');
    expect(budgetAlertInstructions('vi')).toContain('Vietnamese');
    expect(budgetAlertPrompt(FACTS_EN)).toContain('Flagged expense categories:');
  });

  it('accepts concise hedged commentary in VI and EN', () => {
    const viOk = checkBudgetAlertSentence(FACTS_VI, {
      sentence: 'Nhóm chi phí quảng cáo có dấu hiệu vượt hạn mức tháng, trong khi nhóm vận chuyển đang tiệm cận ngân sách dự kiến.',
    });
    expect(viOk.kind).toBe('sentence');

    const enOk = checkBudgetAlertSentence(FACTS_EN, {
      sentence: 'Advertising spend appears to exceed the monthly cap, while logistics spend is approaching the threshold.',
    });
    expect(enOk.kind).toBe('sentence');
  });

  it('refuses digits, dates, links, advice, promises, unhedged text, empty, or over-length output', () => {
    expect(checkBudgetAlertSentence(FACTS_VI, null)).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(checkBudgetAlertSentence(FACTS_VI, { sentence: '   ' })).toEqual({ kind: 'none', code: 'EMPTY' });
    expect(
      checkBudgetAlertSentence(FACTS_VI, {
        sentence: 'Nhóm quảng cáo có dấu hiệu vượt 108% ngân sách.',
      }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkBudgetAlertSentence(FACTS_EN, {
        sentence: 'Advertising spend appears high in October.',
      }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkBudgetAlertSentence(FACTS_EN, {
        sentence: 'Advertising spend appears high; see https://example.com for details.',
      }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkBudgetAlertSentence(FACTS_EN, {
        sentence: 'Advertising spend appears high so you should cut costs right away.',
      }),
    ).toEqual({ kind: 'none', code: 'ADVICE' });
    expect(
      checkBudgetAlertSentence(FACTS_VI, {
        sentence: 'Nhóm quảng cáo có dấu hiệu tăng và chắc chắn sẽ vượt hạn mức.',
      }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(
      checkBudgetAlertSentence(FACTS_EN, {
        sentence: 'Advertising spend is high this period.',
      }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
    expect(
      checkBudgetAlertSentence(FACTS_EN, {
        sentence: 'Advertising may rise. '.repeat(30),
      }),
    ).toEqual({ kind: 'none', code: 'TOO_LONG' });
  });
});

describe('InboxReader.budgetAlertSentence', () => {
  it('skips model call when quiet and validates model output when flagged', async () => {
    let calls = 0;
    const reader = new InboxReader(STUB_CONFIG, {
      budgetAlert: async () => {
        calls += 1;
        return {
          output: {
            sentence: 'Nhóm quảng cáo có dấu hiệu vượt hạn mức tháng và nhóm vận chuyển đang tiệm cận ngân sách.',
          },
          usage: { inputTokens: 20, outputTokens: 12 },
        };
      },
    });

    expect(await reader.budgetAlertSentence(QUIET_FACTS)).toEqual({ kind: 'none', code: 'QUIET' });
    expect(calls).toBe(0);

    const used: Array<{ inputTokens: number; outputTokens: number }> = [];
    const res = await reader.budgetAlertSentence(FACTS_VI, (u) => used.push(u));
    expect(res.kind).toBe('sentence');
    expect(calls).toBe(1);
    expect(used).toEqual([{ inputTokens: 20, outputTokens: 12 }]);
  });
});
