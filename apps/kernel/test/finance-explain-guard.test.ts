// SPDX-License-Identifier: AGPL-3.0-only
// What the finance `explain` handlers do around their report (#8226). With no model reader the report is not read: the one check the read made on the way (finance.explain.access) is, and the answer is the
// `off` the explain function itself gives. With a reader the report is read once and handed to the explain function. The `off` literals the handlers carry are checked here against the explain functions, so the
// two cannot drift, and each function is shown to answer `off` before it looks at the figures.
import { describe, expect, it, vi } from 'vitest';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { cashForecastAi, explainCashForecast } from '../src/finance-cash-forecast-ai.ts';
import { explainOrOff } from '../src/finance-explain-guard.ts';
import { expenseVarianceAi, explainExpenseVariance } from '../src/finance-expense-variance-ai.ts';
import { explainOverview, overviewAi } from '../src/finance-overview-ai.ts';
import { explainQuarterSummary, quarterSummaryAi } from '../src/finance-quarter-summary-ai.ts';
import { explainUnusualEntries, unusualEntriesAi } from '../src/finance-unusual-entries-ai.ts';

const CTX = { actor: 'member', orgId: 'org-1' };
// Figures nobody may look at: any read of them fails the test.
const UNTOUCHABLE = new Proxy({}, { get: () => { throw new Error('the explain function looked at the figures with no model to ask'); } }) as never;

type Answer = { ai: 'off' | 'used'; text: string | null };

function setup(hasReader: boolean, accessFails = false) {
  const calls: Array<{ name: string; input: unknown }> = [];
  const runtime = {
    query: vi.fn(async (name: string, input: unknown) => {
      calls.push({ name, input });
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

  it('with a reader reads the report once, makes no separate check and gives the explain function the figures', async () => {
    const t = setup(true);
    expect(await t.run(undefined)).toEqual({ ai: 'used', text: 'figures 1' });
    expect(t.read).toHaveBeenCalledTimes(1);
    expect(t.explain).toHaveBeenCalledTimes(1);
    expect(t.explain).toHaveBeenCalledWith({ figures: 1 });
    expect(t.runtime.query).not.toHaveBeenCalled();
  });

  it('with a reader a failing read fails the note, as before', async () => {
    const runtime = { query: vi.fn() };
    await expect(
      explainOrOff<never, Answer, typeof CTX>({ runtime, ctx: CTX, hasReader: true, legalEntityId: undefined, off: { ai: 'off', text: null }, read: async () => { throw new Error('read failed'); }, explain: async () => ({ ai: 'off', text: null }) }),
    ).rejects.toThrow('read failed');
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
