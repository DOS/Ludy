// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's explanation of the quarterly CIT estimate worksheet on the API side (#6710), with a stand-in reader: the model is told the worksheet's own figures, its one rate with the basis and its two dates
// only (no entity id, no name), every AI state without usable text returns null text (the worksheet is unchanged), the text is kept by org, entity, language and facts, and a refusal or an error never quotes a figure
// or the model's answer in the logs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, citEstimateFactsText, type CitEstimateFacts, type CitEstimateNoteResult } from '@ludy/agent';
import type { FinanceCitEstimate } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { CIT_ESTIMATE_KEEP_MS, citEstimateAi, citEstimateFacts, explainCitEstimate, type CitEstimateAi } from '../src/finance-cit-estimate-ai.ts';

const ORG = 'org-1';
const USER = 'user-1';
const ENTITY = '11111111-1111-4111-8111-111111111111';
const ESTIMATE: FinanceCitEstimate = {
  quarter: '2026-Q3',
  legalEntityId: ENTITY,
  year: 2026,
  from: '2026-01-01',
  to: '2026-09-30',
  quarterEnded: true,
  calendarYear: true,
  empty: false,
  profitYtd: '500000000',
  profitQuarter: '120000000',
  rate: { percent: '17', basis: 'reduced_17', priorYearRevenue: '8000000000', revenueSource: 'books', scaledMonths: null, unscaledRevenue: null, priorYearParts: { sales: '8000000000', deductions: '0', financial: '0', other: '0' }, source: 'Luật 67/2025/QH15 Điều 10 khoản 3' },
  estimateYtd: '85000000',
  estimateQuarter: '20400000',
  booked: { debit: '10000000', credit: '60000000', balance: '50000000', priorYearTrueUps: '0' },
  toBook: '25000000',
  notCounted: ['non_deductible', 'incentives', 'loss_carry_forward', 'related_party', 'excluded_income'],
  inputs: {
    thisYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
    priorYear: {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    },
  },
};

function setup(answer: ((facts: CitEstimateFacts) => Promise<CitEstimateNoteResult>) | null, budget = new DraftBudget()) {
  const asked: CitEstimateFacts[] = [];
  const ai: CitEstimateAi = citEstimateAi(
    answer
      ? {
          citEstimateNote: async (facts) => {
            asked.push(facts);
            return answer(facts);
          },
        }
      : null,
    budget,
  );
  return { ai, asked };
}

const SAID: CitEstimateNoteResult = { kind: 'note', text: 'Thuế TNDN ước tính từ đầu năm đến nay là 85.000.000 đồng.' };

afterEach(() => vi.restoreAllMocks());

describe('citEstimateFacts', () => {
  it('carries the worksheet figures, the rate with its basis and the dates, and no entity id or source text', () => {
    const facts = citEstimateFacts(ESTIMATE, 'vi');
    expect(facts).toEqual({
      language: 'vi',
      year: 2026,
      from: '2026-01-01',
      to: '2026-09-30',
      quarterEnded: true,
      profitYtd: '500000000',
      profitQuarter: '120000000',
      percent: '17',
      basis: 'reduced_17',
      priorYearRevenue: '8000000000',
      revenueSource: 'books',
      scaledMonths: null,
      estimateYtd: '85000000',
      estimateQuarter: '20400000',
      bookedDebit: '10000000',
      bookedCredit: '60000000',
      bookedBalance: '50000000',
    });
    const serialized = JSON.stringify(facts) + citEstimateFactsText(facts);
    expect(serialized).not.toContain(ENTITY);
    expect(serialized).not.toContain('Luật 67/2025/QH15');
    expect(citEstimateFacts({ ...ESTIMATE, rate: { ...ESTIMATE.rate, basis: 'standard_unknown_revenue', percent: '20', priorYearRevenue: null } }, 'en')).toMatchObject({ language: 'en', basis: 'standard_unknown_revenue', priorYearRevenue: null });
  });
});

describe('explainCitEstimate', () => {
  it('asks the model once with the worksheet facts and returns the used text', async () => {
    const { ai, asked } = setup(async () => SAID);
    expect(await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'vi')).toEqual({ ai: 'used', text: SAID.kind === 'note' ? SAID.text : null });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.language).toBe('vi');
    expect(asked[0]?.percent).toBe('17');
  });

  it('returns off with null text and no call when there is no reader', async () => {
    const { ai, asked } = setup(null);
    expect(await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'vi')).toEqual({ ai: 'off', text: null });
    expect(asked).toEqual([]);
  });

  it('keeps the text by org, entity, language and facts within the keep time', async () => {
    let at = 1_000;
    const { ai, asked } = setup(async () => SAID);
    await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'vi', () => at);
    at += CIT_ESTIMATE_KEEP_MS - 1;
    expect((await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'vi', () => at)).ai).toBe('used');
    expect(asked).toHaveLength(1);
    at += 2;
    await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'vi', () => at);
    expect(asked).toHaveLength(2);
    await explainCitEstimate(ai, 'org-2', USER, ESTIMATE, 'vi', () => at);
    await explainCitEstimate(ai, ORG, USER, { ...ESTIMATE, legalEntityId: '22222222-2222-4222-8222-222222222222' }, 'vi', () => at);
    await explainCitEstimate(ai, ORG, USER, ESTIMATE, 'en', () => at);
    await explainCitEstimate(ai, ORG, USER, { ...ESTIMATE, estimateYtd: '90000000' }, 'vi', () => at);
    expect(asked).toHaveLength(6);
  });

  it('returns busy when the member\'s calls are too frequent and budget when the org\'s AI budget is spent', async () => {
    const tight = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const first = setup(async () => SAID, tight);
    expect((await explainCitEstimate(first.ai, ORG, USER, ESTIMATE, 'vi')).ai).toBe('used');
    expect(await explainCitEstimate(first.ai, ORG, USER, { ...ESTIMATE, profitYtd: '600000000' }, 'vi')).toEqual({ ai: 'busy', text: null });
    const spent = setup(async () => {
      throw new AiBudgetExhaustedError('org', null);
    });
    expect(await explainCitEstimate(spent.ai, ORG, USER, ESTIMATE, 'vi')).toEqual({ ai: 'budget', text: null });
  });

  it('returns failed without text on a refusal or an error and logs only the code or the error name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = setup(async () => ({ kind: 'none', code: 'ADVICE' }));
    expect(await explainCitEstimate(refused.ai, ORG, USER, ESTIMATE, 'vi')).toEqual({ ai: 'failed', text: null });
    const broken = setup(async () => {
      throw new Error('boom: 500000000');
    });
    expect(await explainCitEstimate(broken.ai, ORG, USER, ESTIMATE, 'vi')).toEqual({ ai: 'failed', text: null });
    expect(log.mock.calls.flat().join(' ')).not.toContain('500000000');
  });
});
