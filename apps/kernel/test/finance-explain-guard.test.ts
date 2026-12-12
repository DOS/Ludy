// SPDX-License-Identifier: AGPL-3.0-only
// What the finance `explain` handlers do around their report (#8226). With no model reader the report is not read: the one check the read made on the way (finance.explain.access) is, and the answer is the
// `off` the explain function itself gives. With a reader the report is read once and handed to the explain function. The `off` literals the handlers carry are checked here against the explain functions, so the
// two cannot drift, and each function is shown to answer `off` before it looks at the figures.
import { describe, expect, it, vi } from 'vitest';
import type { ManagerialPnlReport, TaxRiskAuditReport } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { cashForecastAi, explainCashForecast } from '../src/finance-cash-forecast-ai.ts';
import { explainOrOff, isFinanceAiStopped, withKillSwitchOff } from '../src/finance-explain-guard.ts';
import { exportTemplateSuggestAi, suggestExportTemplateDraft } from '../src/finance-export-template-suggest-ai.ts';
import { expenseVarianceAi, explainExpenseVariance } from '../src/finance-expense-variance-ai.ts';
import { explainMonthEndSummary, monthEndSummaryAi } from '../src/finance-month-end-summary-ai.ts';
import { explainOverview, overviewAi } from '../src/finance-overview-ai.ts';
import { explainQuarterSummary, quarterSummaryAi } from '../src/finance-quarter-summary-ai.ts';
import { explainUnusualEntries, unusualEntriesAi } from '../src/finance-unusual-entries-ai.ts';

const CTX = { actor: 'member', orgId: 'org-1' };
// Figures nobody may look at: any read of them fails the test.
const UNTOUCHABLE = new Proxy({}, { get: () => { throw new Error('the explain function looked at the figures with no model to ask'); } }) as never;

type Answer = { ai: 'off' | 'used'; text: string | null };

function setup(hasReader: boolean, accessFails = false, killSwitchStopped = false) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const runtime = {
    query: vi.fn(async (name: string, input: unknown) => {
      calls.push({ name, input });
      if (name === 'finance.ly_ops.kill_switch.check') {
        return { stopped: killSwitchStopped };
      }
      if (accessFails) throw Object.assign(new Error('refused'), { code: 'LEGAL_ENTITY_NOT_ALLOWED' });
      return { ok: true };
    }),
  };
  const read = vi.fn(async () => ({ figures: 1 }));
  const explain = vi.fn(async (facts: { figures: number }): Promise<Answer> => ({ ai: 'used', text: `figures ${facts.figures}` }));
  const run = (legalEntityId: string | undefined) => explainOrOff<{ figures: number }, Answer, typeof CTX>({ runtime, ctx: CTX, hasReader, legalEntityId, off: { ai: 'off', text: null }, read, explain });
  return { calls, runtime, read, explain, run };
}

describe('explainOrOff', () => {
  it('with no reader reads no report, makes the entity check once and answers off', async () => {
    const t = setup(false);
    expect(await t.run('11111111-1111-4111-8111-111111111111')).toEqual({ ai: 'off', text: null });
    expect(t.read).not.toHaveBeenCalled();
    expect(t.explain).not.toHaveBeenCalled();
    expect(t.calls).toEqual([{ name: 'finance.explain.access', input: { legalEntityId: '11111111-1111-4111-8111-111111111111' } }]);
  });

  it('checks the default entity when none is named', async () => {
    const t = setup(false);
    await t.run(undefined);
    expect(t.calls).toEqual([{ name: 'finance.explain.access', input: {} }]);
  });

  it('keeps the refusal of the entity check: it is raised, never answered as off', async () => {
    const t = setup(false, true);
    await expect(t.run('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    expect(t.read).not.toHaveBeenCalled();
  });

  it('with a reader and kill switch clear checks kill switch, reads the report once and gives the explain function the figures', async () => {
    const t = setup(true, false, false);
    expect(await t.run(undefined)).toEqual({ ai: 'used', text: 'figures 1' });
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.explain).toHaveBeenCalledTimes(1);
    expect(t.explain).toHaveBeenCalledWith({ figures: 1 });
    expect(t.calls).toEqual([
      { name: 'finance.ly_ops.kill_switch.check', input: {} },
      { name: 'finance.ly_ops.kill_switch.check', input: {} },
    ]);
  });

  it('re-checks kill switch after read() so engaging kill switch mid-report stops the LLM call', async () => {
    let checkCount = 0;
    const runtime = {
      query: vi.fn(async (name: string) => {
        if (name === 'finance.ly_ops.kill_switch.check') {
          checkCount += 1;
          return { stopped: checkCount >= 2 };
        }
        return { ok: true };
      }),
    };
    const read = vi.fn(async () => ({ figures: 42 }));
    const explain = vi.fn(async (): Promise<Answer> => ({ ai: 'used', text: 'should not run' }));
    const result = await explainOrOff({
      runtime,
      ctx: CTX,
      hasReader: true,
      legalEntityId: undefined,
      off: { ai: 'off' as const, text: null },
      read,
      explain,
    });
    expect(result).toEqual({ ai: 'off', text: null });
    expect(read).toHaveBeenCalledTimes(1);
    expect(explain).not.toHaveBeenCalled();
  });

  it('with a reader and kill switch engaged skips report read and LLM, checks entity access, and returns off', async () => {
    const t = setup(true, false, true);
    expect(await t.run('11111111-1111-4111-8111-111111111111')).toEqual({ ai: 'off', text: null });
    expect(t.read).not.toHaveBeenCalled();
    expect(t.explain).not.toHaveBeenCalled();
    expect(t.calls).toEqual([
      { name: 'finance.ly_ops.kill_switch.check', input: {} },
      { name: 'finance.explain.access', input: { legalEntityId: '11111111-1111-4111-8111-111111111111' } },
    ]);
  });

  it('with a reader and kill switch engaged still refuses disallowed legal entities', async () => {
    const t = setup(true, true, true);
    await expect(t.run('11111111-1111-4111-8111-111111111111')).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });
    expect(t.read).not.toHaveBeenCalled();
    expect(t.explain).not.toHaveBeenCalled();
  });

  it('with a reader a failing read fails the note, as before', async () => {
    const runtime = { query: vi.fn(async () => ({ stopped: false })) };
    await expect(
      explainOrOff<never, Answer, typeof CTX>({ runtime, ctx: CTX, hasReader: true, legalEntityId: undefined, off: { ai: 'off', text: null }, read: async () => { throw new Error('read failed'); }, explain: async () => ({ ai: 'off', text: null }) }),
    ).rejects.toThrow('read failed');
  });
});

describe('withKillSwitchOff and deterministic AI-off fallbacks (#8356)', () => {
  it('skips kill-switch query when reader is already null', async () => {
    const runtime = { query: vi.fn() };
    const ai = { reader: null, budget: new DraftBudget() };
    const resolved = await withKillSwitchOff(runtime, CTX, ai);
    expect(resolved).toBe(ai);
    expect(runtime.query).not.toHaveBeenCalled();
  });

  it('returns stopped boolean from finance.ly_ops.kill_switch.check', async () => {
    const runtimeOn = { query: vi.fn(async () => ({ stopped: true })) };
    const runtimeOff = { query: vi.fn(async () => ({ stopped: false })) };
    expect(await isFinanceAiStopped(runtimeOn, CTX)).toBe(true);
    expect(await isFinanceAiStopped(runtimeOff, CTX)).toBe(false);
  });

  it('stops LLM invocation on financeMonthEnd.summary and returns deterministic AI-off fallback when kill switch is engaged', async () => {
    const monthEndSummary = vi.fn(async () => ({
      kind: 'summary' as const,
      summary: 'LLM text',
      topActions: [{ actionKey: 'lock_period' as const, reason: 'All clean' }],
    }));
    const runtime = { query: vi.fn(async () => ({ stopped: true })) };
    const baseAi = monthEndSummaryAi({ monthEndSummary }, new DraftBudget());
    const effectiveAi = await withKillSwitchOff(runtime, CTX, baseAi);
    expect(effectiveAi.reader).toBeNull();

    const audit: TaxRiskAuditReport = {
      month: '2026-10',
      legalEntityId: '11111111-1111-4111-8111-111111111111',
      regime: 'tt133',
      score: 100,
      riskBand: 'low_risk',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: [],
      findings: [],
    };
    const pnl: ManagerialPnlReport = {
      month: '2026-10',
      legalEntityId: '11111111-1111-4111-8111-111111111111',
      regime: 'tt133',
      stockClosePending: false,
      summary: {
        grossRevenue: '0',
        revenueDeductions: '0',
        netRevenue: '0',
        cogs: '0',
        grossProfit: '0',
        grossMarginPct: null,
        sellingExpenses: '0',
        adminExpenses: '0',
        operatingExpenses: '0',
        operatingContribution: '0',
        operatingContributionLabel: 'Lợi nhuận từ hoạt động SXKD trước thu chi tài chính',
        operatingContributionMarginPct: null,
      },
      comparison: null,
      byChannel: [],
      bySku: [],
      byCustomer: [],
    };

    const result = await explainMonthEndSummary(effectiveAi, 'org-1', 'user-1', audit, pnl, 'not_filed', 'vi');
    expect(result.ai).toBe('off');
    expect(result.fallback).toBe(true);
    expect(monthEndSummary).not.toHaveBeenCalled();
  });

  it('stops LLM invocation on exportTemplates.suggest and returns deterministic AI-off fallback when kill switch is engaged', async () => {
    const suggestExportTemplate = vi.fn(async () => ({
      aiStatus: 'ok' as const,
      sheetName: 'AI Sheet',
      dateFormat: 'DD/MM/YYYY' as const,
      columns: [{ header: 'Ngày', fieldKey: 'entryDate' as const }],
    }));
    const runtime = { query: vi.fn(async () => ({ stopped: true })) };
    const baseAi = exportTemplateSuggestAi({ suggestExportTemplate }, new DraftBudget());
    const effectiveAi = await withKillSwitchOff(runtime, CTX, baseAi);
    expect(effectiveAi.reader).toBeNull();

    const result = await suggestExportTemplateDraft(effectiveAi, 'org-1', 'user-1', {
      voucherKind: 'cash',
      prompt: 'unknown custom columns xyz',
      language: 'en',
    });
    expect(result.source).toBe('deterministic');
    expect(result.aiStatus).toBe('off');
    expect(suggestExportTemplate).not.toHaveBeenCalled();
  });
});

describe('the off answers of the handlers', () => {
  const budget = () => new DraftBudget();

  it('are what the explain functions answer with no reader, before they look at the figures', async () => {
    expect(await explainCashForecast(cashForecastAi(null, budget()), 'org', 'user', UNTOUCHABLE, 'vi')).toEqual({ ai: 'off', text: null });
    expect(await explainOverview(overviewAi(null, budget()), 'org', 'user', UNTOUCHABLE, 'vi')).toEqual({ ai: 'off', text: null });
    expect(await explainExpenseVariance(expenseVarianceAi(null, budget()), 'org', 'user', UNTOUCHABLE, 'vi')).toEqual({ ai: 'off', notes: [] });
    expect(await explainUnusualEntries(unusualEntriesAi(null, budget()), 'org', 'user', UNTOUCHABLE, 'vi')).toEqual({ ai: 'off', notes: [] });
    expect(await explainQuarterSummary(quarterSummaryAi(null, budget()), 'org', 'user', UNTOUCHABLE, 'vi')).toEqual({ ai: 'off', notes: [] });
  });
});
