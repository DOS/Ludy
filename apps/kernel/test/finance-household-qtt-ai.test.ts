// SPDX-License-Identifier: AGPL-3.0-only
// The finance coworker's plain-words explanation of 02/CNKD-TNCN-QTT on the API side (#5293), with a stand-in reader: zero PII reaches the model, every AI state without usable text returns null text
// (leaving the worksheet and Excel export unchanged), caching keys by org/entity/language/facts, and errors/refusals never quote worksheet figures or model output in logs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, householdQttFactsText, type HouseholdQttFacts, type HouseholdQttNoteResult } from '@ludy/agent';
import type { HouseholdQtt } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { HOUSEHOLD_QTT_KEEP_MS, explainHouseholdQtt, householdQttAi, householdQttFacts, type HouseholdQttAi } from '../src/finance-household-qtt-ai.ts';

const ORG = 'org-1';
const USER = 'user-1';
const ENTITY = 'entity-1';
const LINE_LABELS: Record<string, string> = {
  '09': 'Doanh thu',
  '09a': 'Doanh thu ngoài sàn',
  '09b': 'Doanh thu sàn đã khấu trừ',
  '09c': 'Doanh thu sàn không thanh toán',
  '10': 'Các khoản chi được trừ',
  '10a': 'Chi phí nguyên liệu',
  '10b': 'Chi phí tiền lương',
  '10c': 'Chi phí khấu hao',
  '10d': 'Chi phí dịch vụ mua ngoài',
  '10đ': 'Chi phí lãi vay',
  '10e': 'Chi khác',
  '11': 'Thu nhập tính thuế',
  '12': 'Thuế suất',
  '13': 'Số thuế phát sinh',
  '14': 'Thuế đã khấu trừ',
  '15': 'Thuế đã tạm nộp',
  '16': 'Thuế được giảm',
  '17': 'Tổng số thuế còn phải nộp',
  '18': 'Thuế được miễn',
  '19': 'Còn phải nộp sau miễn',
  '20': 'Nộp thừa',
};
const AMOUNTS: Record<string, string> = {
  '09': '1700000000',
  '09a': '1500000000',
  '09b': '200000000',
  '09c': '0',
  '10': '870000000',
  '10a': '700000000',
  '10b': '0',
  '10c': '0',
  '10d': '0',
  '10đ': '20000000',
  '10e': '150000000',
  '11': '830000000',
  '12': '15',
  '13': '124500000',
  '14': '10000000',
  '15': '50000000',
  '16': '0',
  '17': '64500000',
  '18': '0',
  '19': '64500000',
  '20': '0',
};
const SHEET: HouseholdQtt = {
  period: { year: 2026, from: '2026-01-01', to: '2026-12-31', ended: false },
  household: { name: 'Hộ kinh doanh Nguyễn Văn Secret', taxCode: '0109998887', representativeName: 'Nguyễn Văn Secret' },
  form: { form: '02/CNKD-TNCN-QTT', version: '2026.1', name: 'Tờ khai quyết toán bí mật', status: 'commentary' },
  lines: Object.keys(LINE_LABELS).map((code) => ({ code, label: LINE_LABELS[code]!, amount: AMOUNTS[code] ?? null })),
  rate: { revenueOver: '0', percent: '15', effectiveFrom: '2026-01-01', status: 'commentary' },
  threshold: '1000000000',
  unmappedCosts: '0',
  flaggedExpenses: [],
  excludedExpensesTotal: '0',
  holds: [],
  notes: ['costs_not_checked', 'year_not_ended', 'reduction_not_in_form'],
  entered: { withheld: '10000000', prepaid: '50000000', noPaymentRevenue: '0' },
  reduction: {
    percent: '30',
    ceiling: '10000000000',
    applies: true,
    cut: '37350000',
    before: { tax: '124500000', payable: '64500000', exempt: '0', due: '64500000', overpaid: '0' },
    after: { tax: '87150000', payable: '27150000', exempt: '0', due: '27150000', overpaid: '0' },
    effectiveFrom: '2026-01-01',
    status: 'commentary',
  },
  unconfirmed: [],
  commentary: true,
};

function setup(answer: ((facts: HouseholdQttFacts) => Promise<HouseholdQttNoteResult>) | null, budget = new DraftBudget()) {
  const asked: HouseholdQttFacts[] = [];
  const ai: HouseholdQttAi = householdQttAi(
    answer
      ? {
          householdQttNote: async (facts) => {
            asked.push(facts);
            return answer(facts);
          },
        }
      : null,
    budget,
  );
  return { ai, asked };
}

const SAID: HouseholdQttNoteResult = {
  kind: 'note',
  text: 'Doanh thu [09] 1.700.000.000 đồng từ tài khoản 511 trừ chi phí [10] 870.000.000 đồng.',
};

afterEach(() => vi.restoreAllMocks());

describe('householdQttFacts', () => {
  it('strips all household PII and form display names while keeping deterministic figures and holds', () => {
    const facts = householdQttFacts(SHEET, 'vi');
    const serialized = JSON.stringify(facts) + householdQttFactsText(facts);
    expect(serialized).not.toContain('Nguyễn Văn Secret');
    expect(serialized).not.toContain('0109998887');
    expect(serialized).not.toContain('Tờ khai quyết toán bí mật');
    expect(facts.revenue).toBe('1700000000');
    expect(facts.costs.interest).toBe('20000000');
    expect(facts.reduction?.afterDue).toBe('27150000');
  });

  it('omits rate when line [12] on the worksheet is held', () => {
    const heldSheet: HouseholdQtt = {
      ...SHEET,
      lines: SHEET.lines.map((l) => (l.code === '12' || l.code === '13' ? { ...l, amount: null } : l)),
      holds: ['loss'],
    };
    const facts = householdQttFacts(heldSheet, 'vi');
    expect(facts.rate).toBeNull();
    expect(householdQttFactsText(facts)).toContain('Rate band [12]: held');
  });
});

describe('explainHouseholdQtt', () => {
  it('asks the model once with non-PII facts and returns used explanation', async () => {
    const { ai, asked } = setup(async () => SAID);
    expect(await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'vi')).toEqual({ ai: 'used', text: SAID.text });
    expect(asked).toHaveLength(1);
    expect(asked[0]?.language).toBe('vi');
  });

  it('returns off with null text and zero calls when reader is null', async () => {
    const { ai, asked } = setup(null);
    expect(await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'vi')).toEqual({ ai: 'off', text: null });
    expect(asked).toEqual([]);
  });

  it('caches explanations by org, legal entity, language, and facts within TTL', async () => {
    let at = 1_000;
    const { ai, asked } = setup(async () => SAID);
    await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'vi', () => at);
    at += HOUSEHOLD_QTT_KEEP_MS - 1;
    expect((await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'vi', () => at)).ai).toBe('used');
    expect(asked).toHaveLength(1);
    at += 2;
    await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'vi', () => at);
    expect(asked).toHaveLength(2);
    await explainHouseholdQtt(ai, 'org-2', USER, ENTITY, SHEET, 'vi', () => at);
    await explainHouseholdQtt(ai, ORG, USER, 'entity-2', SHEET, 'vi', () => at);
    await explainHouseholdQtt(ai, ORG, USER, ENTITY, SHEET, 'en', () => at);
    await explainHouseholdQtt(ai, ORG, USER, ENTITY, { ...SHEET, entered: { ...SHEET.entered, prepaid: '60000000' } }, 'vi', () => at);
    expect(asked).toHaveLength(6);
  });

  it('returns busy when member rate limit triggers and budget when org AI budget is exhausted', async () => {
    const tight = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const first = setup(async () => SAID, tight);
    expect((await explainHouseholdQtt(first.ai, ORG, USER, ENTITY, SHEET, 'vi')).ai).toBe('used');
    expect(await explainHouseholdQtt(first.ai, ORG, USER, ENTITY, { ...SHEET, entered: { ...SHEET.entered, withheld: '0' } }, 'vi')).toEqual({ ai: 'busy', text: null });
    const spent = setup(async () => {
      throw new AiBudgetExhaustedError('org', null);
    });
    expect(await explainHouseholdQtt(spent.ai, ORG, USER, ENTITY, SHEET, 'vi')).toEqual({ ai: 'budget', text: null });
  });

  it('returns failed without text on refusal or error and logs only error name or code', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = setup(async () => ({ kind: 'none', code: 'ADVICE' }));
    expect(await explainHouseholdQtt(refused.ai, ORG, USER, ENTITY, SHEET, 'vi')).toEqual({ ai: 'failed', text: null });
    const broken = setup(async () => {
      throw new Error('boom: 1700000000');
    });
    expect(await explainHouseholdQtt(broken.ai, ORG, USER, ENTITY, SHEET, 'vi')).toEqual({ ai: 'failed', text: null });
    expect(log.mock.calls.flat().join(' ')).not.toContain('1700000000');
  });
});
