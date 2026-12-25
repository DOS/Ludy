// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 20-2 (#12689):
// - Optional bookCurrency propagation on zBankAccountSuggestRead
// - Currency-aware high_value_amount confidence capping across learned, keyword, and AI bank account suggestions
//   (USD/EUR/GBP/SGD $1,000 triggers cap, $500 does not; JPY 150,000 triggers cap, 149,999 does not;
//    VND 20,000,000 unchanged)
// - End-to-end handler propagation in modules/finance/src/bank-account-suggest.ts and kernel AI source wiring
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { zBankAccountSuggestRead } from '@ludy/kernel-contract';
import {
  HIGH_VALUE_THRESHOLD_VND,
  evaluateBankAccountSuggestionConfidence,
  highValueThresholdForCurrency,
} from '@ludy/l10n-vn';
import type { QueryContext } from '@ludy/kernel-runtime';

const mockState = vi.hoisted(() => ({
  bookCurrency: 'USD',
  regime: 'us_gaap' as 'us_gaap' | 'uk_gaap' | 'ifrs_sme' | 'tt133' | 'tt99',
  line: {
    id: '0190a000-0000-7000-8000-000000000101',
    bankAccount: '1010',
    date: '2026-12-10',
    description: 'WIRE TRANSFER FEE REF 9912',
    amount: '-1000.00',
    balance: '4000.00',
    reference: 'WIRE-9912',
    ambiguous: false,
    importId: '0190a000-0000-7000-8000-000000000099',
    legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
  },
  learned: null as { code: string; name: string } | null,
}));

vi.mock('../src/accounts.ts', () => ({
  chartAccounts: async (_ctx: unknown, codes: readonly string[]) => {
    const map = new Map<string, { code: string; name: string; active: boolean; custom: boolean }>();
    for (const code of codes) {
      map.set(code, { code, name: `Account ${code}`, active: true, custom: false });
    }
    return map;
  },
}));

vi.mock('../src/bank-account-rules.ts', () => ({
  bankLineRegimeFor: () => mockState.regime,
  learnedAccount: async () => mockState.learned,
}));

vi.mock('../src/bank-match.ts', () => ({
  findBankLine: async () => mockState.line,
  bankLineStates: async () => new Map([[mockState.line.id, { status: 'open' as const }]]),
  readParties: async () => [],
  lineMatchFor: async () => ({ made: { suggested: null, candidates: [] } }),
}));

vi.mock('../src/book-currency.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/book-currency.ts')>();
  return {
    ...actual,
    orgBookCurrency: async () => mockState.bookCurrency,
  };
});

vi.mock('../src/books.ts', () => ({
  booksOn: async () => ({ regime: mockState.regime, chartVersion: '2026.1' }),
}));

const { bankAccountSuggestion } = await import('../src/bank-account-suggest.ts');

const fakeCtx = {
  orgId: '0190a000-0000-7000-8000-0000000000a1',
} as unknown as QueryContext;

describe('zBankAccountSuggestRead contract bookCurrency (#12689)', () => {
  const basePayload = {
    eligible: true,
    direction: 'out' as const,
    description: 'WIRE TRANSFER FEE',
    amount: '1000',
    ambiguous: false,
    options: [{ code: '6300', name: 'Other Operating Expenses' }],
    learned: null,
    keyword: { code: '6300', name: 'Other Operating Expenses' },
    confidenceTier: 'medium' as const,
    confidenceScore: '0.68',
    confidenceReasons: ['bank_account_keyword', 'high_value_amount'] as const,
  };

  it('accepts optional bookCurrency for supported ISO 4217 currencies and stays backward-compatible when omitted', () => {
    expect(zBankAccountSuggestRead.parse(basePayload).bookCurrency).toBeUndefined();
    for (const currency of ['VND', 'USD', 'EUR', 'GBP', 'SGD', 'JPY'] as const) {
      const parsed = zBankAccountSuggestRead.parse({ ...basePayload, bookCurrency: currency });
      expect(parsed.bookCurrency).toBe(currency);
    }
  });

  it('rejects unsupported currency codes', () => {
    expect(zBankAccountSuggestRead.safeParse({ ...basePayload, bookCurrency: 'XYZ' }).success).toBe(false);
    expect(zBankAccountSuggestRead.safeParse({ ...basePayload, bookCurrency: '123' }).success).toBe(false);
  });
});

describe('currency-aware bank account suggestion confidence across learned, keyword, and ai (#12689)', () => {
  it('triggers high_value_amount at $1,000 USD and skips it at $500 USD across all three sources', () => {
    for (const source of ['learned', 'keyword', 'ai'] as const) {
      const atThreshold = evaluateBankAccountSuggestionConfidence({
        source,
        amount: '1000',
        bookCurrency: 'USD',
      });
      expect(atThreshold.tier, `${source} $1,000`).toBe('medium');
      expect(atThreshold.tier, `${source} never high`).not.toBe('high');
      expect(atThreshold.reasons, `${source} $1,000 reasons`).toContain('high_value_amount');

      const belowThreshold = evaluateBankAccountSuggestionConfidence({
        source,
        amount: '500',
        bookCurrency: 'USD',
      });
      expect(belowThreshold.tier, `${source} $500`).toBe('medium');
      expect(belowThreshold.reasons, `${source} $500 reasons`).not.toContain('high_value_amount');
    }
  });

  it('caps high-value EUR, GBP, SGD, and JPY lines accurately while keeping VND 20,000,000 100% unchanged', () => {
    const cases: ReadonlyArray<{
      currency: string;
      below: string;
      atOrAbove: string;
      expectedThreshold: string;
    }> = [
      { currency: 'EUR', below: '999.99', atOrAbove: '1000.00', expectedThreshold: '1000' },
      { currency: 'GBP', below: '500', atOrAbove: '1000', expectedThreshold: '1000' },
      { currency: 'SGD', below: '999.50', atOrAbove: '1000', expectedThreshold: '1000' },
      { currency: 'JPY', below: '149999', atOrAbove: '150000', expectedThreshold: '150000' },
      { currency: 'VND', below: '19999999', atOrAbove: HIGH_VALUE_THRESHOLD_VND, expectedThreshold: '20000000' },
    ];

    for (const c of cases) {
      expect(highValueThresholdForCurrency(c.currency), c.currency).toBe(c.expectedThreshold);
      for (const source of ['learned', 'keyword', 'ai'] as const) {
        const below = evaluateBankAccountSuggestionConfidence({
          source,
          amount: c.below,
          bookCurrency: c.currency,
        });
        expect(below.reasons, `${c.currency} ${source} below`).not.toContain('high_value_amount');

        const high = evaluateBankAccountSuggestionConfidence({
          source,
          amount: `-${c.atOrAbove}`,
          bookCurrency: c.currency,
        });
        expect(high.tier, `${c.currency} ${source} high`).toBe('medium');
        expect(high.reasons, `${c.currency} ${source} high`).toContain('high_value_amount');
      }
    }

    // Omitted bookCurrency defaults to VND 20,000,000 (zero regression).
    expect(
      evaluateBankAccountSuggestionConfidence({ source: 'ai', amount: '1000' }).reasons,
    ).not.toContain('high_value_amount');
    expect(
      evaluateBankAccountSuggestionConfidence({ source: 'ai', amount: '20000000' }).reasons,
    ).toContain('high_value_amount');
  });
});

describe('finance.bank.account_suggestion handler bookCurrency propagation (#12689)', () => {
  beforeEach(() => {
    mockState.bookCurrency = 'USD';
    mockState.regime = 'us_gaap';
    mockState.learned = null;
    mockState.line = {
      id: '0190a000-0000-7000-8000-000000000101',
      bankAccount: '1010',
      date: '2026-12-10',
      description: 'WIRE TRANSFER FEE REF 9912',
      amount: '-1000.00',
      balance: '4000.00',
      reference: 'WIRE-9912',
      ambiguous: false,
      importId: '0190a000-0000-7000-8000-000000000099',
      legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
    };
  });

  it('returns bookCurrency and caps high-value USD learned and keyword suggestions deterministically with AI off', async () => {
    // 1. Keyword match at $1,000 USD -> triggers high_value_amount.
    const usdHighKeyword = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(usdHighKeyword.eligible).toBe(true);
    expect(usdHighKeyword.bookCurrency).toBe('USD');
    expect(usdHighKeyword.keyword?.code).toBe('6300');
    expect(usdHighKeyword.confidenceTier).toBe('medium');
    expect(usdHighKeyword.confidenceReasons).toEqual(['bank_account_keyword', 'high_value_amount']);

    // 2. Keyword match at $500 USD -> does NOT trigger high_value_amount.
    mockState.line = { ...mockState.line, amount: '-500.00' };
    const usdSmallKeyword = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(usdSmallKeyword.bookCurrency).toBe('USD');
    expect(usdSmallKeyword.confidenceTier).toBe('medium');
    expect(usdSmallKeyword.confidenceReasons).toEqual(['bank_account_keyword']);

    // 3. Learned rule at $1,000 USD -> triggers high_value_amount.
    mockState.line = { ...mockState.line, amount: '-1000.00' };
    mockState.learned = { code: '6200', name: 'General and Administrative Expenses' };
    const usdHighLearned = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(usdHighLearned.bookCurrency).toBe('USD');
    expect(usdHighLearned.learned?.code).toBe('6200');
    expect(usdHighLearned.confidenceTier).toBe('medium');
    expect(usdHighLearned.confidenceReasons).toEqual(['bank_account_learned', 'high_value_amount']);

    // 4. Learned rule at $500 USD -> no high_value_amount.
    mockState.line = { ...mockState.line, amount: '-500.00' };
    const usdSmallLearned = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(usdSmallLearned.bookCurrency).toBe('USD');
    expect(usdSmallLearned.confidenceReasons).toEqual(['bank_account_learned']);
  });

  it('propagates bookCurrency for EUR, GBP, SGD, JPY, and VND lines including AI-eligible unmatched lines', async () => {
    // EUR $1,000 keyword cap.
    mockState.bookCurrency = 'EUR';
    mockState.regime = 'ifrs_sme';
    mockState.line = { ...mockState.line, amount: '-1000.00', description: 'WIRE TRANSFER FEE' };
    const eurHigh = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(eurHigh.bookCurrency).toBe('EUR');
    expect(eurHigh.confidenceReasons).toContain('high_value_amount');

    // GBP £1,000 learned cap.
    mockState.bookCurrency = 'GBP';
    mockState.regime = 'uk_gaap';
    mockState.learned = { code: '6200', name: 'Admin Expenses' };
    mockState.line = { ...mockState.line, amount: '-1000.00' };
    const gbpHigh = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(gbpHigh.bookCurrency).toBe('GBP');
    expect(gbpHigh.confidenceReasons).toContain('high_value_amount');

    // JPY 150,000 vs 149,999.
    mockState.bookCurrency = 'JPY';
    mockState.regime = 'ifrs_sme';
    mockState.learned = { code: '6200', name: 'Admin Expenses' };
    mockState.line = { ...mockState.line, amount: '-149999' };
    const jpyBelow = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(jpyBelow.bookCurrency).toBe('JPY');
    expect(jpyBelow.confidenceReasons).not.toContain('high_value_amount');

    mockState.line = { ...mockState.line, amount: '-150000' };
    const jpyHigh = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(jpyHigh.bookCurrency).toBe('JPY');
    expect(jpyHigh.confidenceReasons).toContain('high_value_amount');

    // VND 20,000,000 unchanged.
    mockState.bookCurrency = 'VND';
    mockState.regime = 'tt133';
    mockState.learned = { code: '6422', name: 'Chi phí quản lý doanh nghiệp' };
    mockState.line = { ...mockState.line, amount: '-19999999' };
    const vndBelow = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(vndBelow.bookCurrency).toBe('VND');
    expect(vndBelow.confidenceReasons).not.toContain('high_value_amount');

    mockState.line = { ...mockState.line, amount: '-20000000' };
    const vndHigh = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(vndHigh.bookCurrency).toBe('VND');
    expect(vndHigh.confidenceReasons).toContain('high_value_amount');

    // Unmatched line (eligible for kernel AI fallback) still carries bookCurrency & amount for finance-bank-line-account-ai.ts.
    mockState.bookCurrency = 'SGD';
    mockState.regime = 'ifrs_sme';
    mockState.learned = null;
    mockState.line = { ...mockState.line, amount: '-1000.00', description: 'UNRECOGNIZED MISC CHARGE 77' };
    const sgdAiCandidate = await bankAccountSuggestion.handler(fakeCtx, { bankLineId: mockState.line.id });
    expect(sgdAiCandidate.eligible).toBe(true);
    expect(sgdAiCandidate.learned).toBeNull();
    expect(sgdAiCandidate.keyword).toBeNull();
    expect(sgdAiCandidate.bookCurrency).toBe('SGD');
    expect(sgdAiCandidate.amount).toBe('1000');
  });

  it('wires bookCurrency: read.bookCurrency in apps/kernel/src/finance-bank-line-account-ai.ts with clean SPDX hygiene', () => {
    const aiSrc = readFileSync(
      resolve(import.meta.dirname, '../../../apps/kernel/src/finance-bank-line-account-ai.ts'),
      'utf8',
    );
    const suggestSrc = readFileSync(
      resolve(import.meta.dirname, '../src/bank-account-suggest.ts'),
      'utf8',
    );
    expect(aiSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(suggestSrc.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(aiSrc).toContain('bookCurrency: read.bookCurrency');
    expect(aiSrc).not.toContain('\u2014');
    expect(suggestSrc).not.toContain('\u2014');
  });
});
