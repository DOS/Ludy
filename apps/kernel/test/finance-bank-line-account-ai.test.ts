// SPDX-License-Identifier: AGPL-3.0-only
// The coworker's pick of the account for an open bank line that names no party (#5421), on the API side: code decides the options and the built-in keyword, a line that is not one to suggest for asks no model, a keyword's
// pick needs no model, the model is asked once with the direction, the masked statement text and the options, a pick outside the options is nothing, an answer is kept, and every state with no suggestion is named and
// never quoted. A stub model stands in for the real one.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type BankLineAccountFacts, type BankLineAccountResult } from '@ludy/agent';
import type { BankAccountSuggestRead } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { BANK_LINE_ACCOUNT_KEEP_MS, BANK_LINE_ACCOUNT_REFUSED_KEEP_MS, bankLineAccountAi, suggestBankLineAccount } from '../src/finance-bank-line-account-ai.ts';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const OPTIONS = [
  { code: '6422', name: 'Chi phí quản lý doanh nghiệp' },
  { code: '635', name: 'Chi phí tài chính' },
];
const read = (over: Partial<BankAccountSuggestRead> = {}): BankAccountSuggestRead => ({
  eligible: true,
  direction: 'out',
  description: 'Thanh toan dich vu TK 190012345678',
  options: OPTIONS,
  learned: null,
  keyword: null,
  ...over,
});

function setup(answer: ((facts: BankLineAccountFacts) => Promise<BankLineAccountResult>) | null, budget = new DraftBudget()) {
  const asked: BankLineAccountFacts[] = [];
  const ai = bankLineAccountAi(answer ? { bankLineAccount: async (facts) => (asked.push(facts), answer(facts)) } : null, budget);
  return { ai, asked };
}

afterEach(() => vi.restoreAllMocks());

describe('suggestBankLineAccount', () => {
  it('asks the model once and answers with the option it picked, named as the coworker\'s and capped below high', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '635' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read())).toEqual({
      ai: 'used',
      suggestion: {
        account: '635',
        name: 'Chi phí tài chính',
        source: 'ai',
        confidenceTier: 'medium',
        confidenceScore: '0.58',
        confidenceReasons: ['bank_account_ai_suggested'],
      },
    });
    expect(asked).toEqual([{ direction: 'out', description: 'Thanh toan dich vu TK 190012345678', options: OPTIONS }]);
  });

  it('caps ambiguous LLM picks at low tier (#8838)', async () => {
    const { ai } = setup(async () => ({ kind: 'choice', code: '635' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ ambiguous: true }))).toEqual({
      ai: 'used',
      suggestion: {
        account: '635',
        name: 'Chi phí tài chính',
        source: 'ai',
        confidenceTier: 'low',
        confidenceScore: '0.33',
        confidenceReasons: ['bank_account_ai_suggested', 'bank_match_ambiguous'],
      },
    });
  });

  it('makes no call for a line that is not one to suggest for, and answers none', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '635' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ eligible: false, options: [] }))).toEqual({ ai: 'none', suggestion: null });
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ options: [] }))).toEqual({ ai: 'none', suggestion: null });
    expect(asked).toEqual([]);
  });

  it('returns the learned rule pick first, ahead of keyword and model, even with AI off', async () => {
    const learned = { code: '635', name: 'Chi phí tài chính' };
    const keyword = { code: '6422', name: 'Chi phí quản lý doanh nghiệp' };
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '6422' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ learned, keyword }))).toEqual({
      ai: 'none',
      suggestion: {
        account: '635',
        name: learned.name,
        source: 'learned',
        confidenceTier: 'medium',
        confidenceScore: '0.78',
        confidenceReasons: ['bank_account_learned'],
      },
    });
    expect(asked).toEqual([]);
    expect(await suggestBankLineAccount(setup(null).ai, ORG, USER, read({ learned, keyword }))).toEqual({
      ai: 'none',
      suggestion: {
        account: '635',
        name: learned.name,
        source: 'learned',
        confidenceTier: 'medium',
        confidenceScore: '0.78',
        confidenceReasons: ['bank_account_learned'],
      },
    });
  });

  it('returns the built-in keyword pick with no model call, whatever the state of AI', async () => {
    const keyword = { code: '6422', name: 'Chi phí quản lý doanh nghiệp' };
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '635' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ keyword }))).toEqual({
      ai: 'none',
      suggestion: {
        account: '6422',
        name: keyword.name,
        source: 'keyword',
        confidenceTier: 'medium',
        confidenceScore: '0.68',
        confidenceReasons: ['bank_account_keyword'],
      },
    });
    expect(asked).toEqual([]);
    expect(await suggestBankLineAccount(setup(null).ai, ORG, USER, read({ keyword }))).toEqual({
      ai: 'none',
      suggestion: {
        account: '6422',
        name: keyword.name,
        source: 'keyword',
        confidenceTier: 'medium',
        confidenceScore: '0.68',
        confidenceReasons: ['bank_account_keyword'],
      },
    });
  });

  it('says off, with no suggestion, when the deployment has no model', async () => {
    expect(await suggestBankLineAccount(setup(null).ai, ORG, USER, read())).toEqual({ ai: 'off', suggestion: null });
  });

  it('refuses a pick that is not one of the options it was given', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { ai } = setup(async () => ({ kind: 'choice', code: '711' }));
    expect(await suggestBankLineAccount(ai, ORG, USER, read())).toEqual({ ai: 'failed', suggestion: null });
  });

  it('keeps a pick by its facts for a while, and keeps a refusal for a shorter while', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '6422' }));
    await suggestBankLineAccount(ai, ORG, USER, read(), () => 1_000);
    await suggestBankLineAccount(ai, ORG, USER, read(), () => 2_000);
    expect(asked).toHaveLength(1);
    await suggestBankLineAccount(ai, ORG, USER, read(), () => 1_000 + BANK_LINE_ACCOUNT_KEEP_MS + 1);
    expect(asked).toHaveLength(2);
    const refused = setup(async () => ({ kind: 'none', code: 'NO_CHOICE' }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await suggestBankLineAccount(refused.ai, ORG, USER, read(), () => 0)).toEqual({ ai: 'failed', suggestion: null });
    expect(await suggestBankLineAccount(refused.ai, ORG, USER, read(), () => 1)).toEqual({ ai: 'failed', suggestion: null });
    expect(refused.asked).toHaveLength(1);
    await suggestBankLineAccount(refused.ai, ORG, USER, read(), () => BANK_LINE_ACCOUNT_REFUSED_KEEP_MS + 1);
    expect(refused.asked).toHaveLength(2);
  });

  it('does not share a kept pick between orgs', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '6422' }));
    await suggestBankLineAccount(ai, ORG, USER, read());
    await suggestBankLineAccount(ai, '33333333-3333-4333-8333-333333333333', USER, read());
    expect(asked).toHaveLength(2);
  });

  it('names the state and never quotes: a spent budget, a failed call', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await suggestBankLineAccount(setup(async () => { throw new AiBudgetExhaustedError('org', null); }).ai, ORG, USER, read())).toEqual({ ai: 'budget', suggestion: null });
    expect(await suggestBankLineAccount(setup(async () => { throw new Error('boom 190012345678'); }).ai, ORG, USER, read())).toEqual({ ai: 'failed', suggestion: null });
    expect(JSON.stringify(spy.mock.calls)).not.toContain('190012345678');
  });

  it('says busy, with no call, when the member asks too often', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'choice', code: '6422' }), new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 60 }));
    await suggestBankLineAccount(ai, ORG, USER, read());
    expect(await suggestBankLineAccount(ai, ORG, USER, read({ description: 'Another line' }))).toEqual({ ai: 'busy', suggestion: null });
    expect(asked).toHaveLength(1);
  });
});
