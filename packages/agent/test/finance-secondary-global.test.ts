// SPDX-License-Identifier: AGPL-3.0-only
// Ly's budget alert and advance settlement on Global books (#12645): the org's own currency and account codes, no Vietnam terms,
// and the Vietnam wording left exactly as it was.
import { describe, expect, it } from 'vitest';
import {
  advanceSettleInstructions,
  budgetAlertFactsText,
  budgetAlertFallbackText,
  budgetAlertInstructions,
  checkBudgetAlertSentence,
  proposeAdvanceSettleBatch,
  validateAdvanceSettleProposal,
  type BudgetAlertFacts,
} from '../src/index.ts';

const VN: BudgetAlertFacts = {
  language: 'en',
  month: '2026-10',
  regime: 'tt133',
  totalBudget: '50000000',
  totalActual: '46000000',
  flaggedCategories: [
    { category: 'payroll_bhxh', status: 'over', percentUsed: '108.5', remaining: '-850000' },
    { category: 'ads', status: 'warning', percentUsed: '84.2', remaining: '1580000' },
  ],
};
const GLOBAL: BudgetAlertFacts = {
  ...VN,
  regime: 'us_gaap',
  currency: 'USD',
  totalBudget: '12500.50',
  totalActual: '11800.25',
  flaggedCategories: [
    { category: 'payroll_bhxh', status: 'over', percentUsed: '108.5', remaining: '-850.75' },
    { category: 'ads', status: 'warning', percentUsed: '84.2', remaining: '1580' },
  ],
};
const VN_TERMS = /dong|đồng|vnd|bhxh/iu;

describe('budget alert on Global books', () => {
  it.each(['USD', 'EUR', 'GBP', 'SGD'])('writes %s amounts with their cents and no Vietnam term', (currency) => {
    const text = budgetAlertFactsText({ ...GLOBAL, currency });
    expect(text).toContain(`Total budget: 12,500.50 ${currency}, total actual: 11,800.25 ${currency}`);
    expect(text).toContain(`remaining minus 850.75 ${currency}`);
    expect(text).toContain(`remaining 1,580.00 ${currency}`);
    expect(text).toContain('Payroll & Statutory Benefits');
    expect(text).not.toMatch(VN_TERMS);
  });

  it('uses the separators of Vietnamese and the precision of the currency', () => {
    const vi = budgetAlertFactsText({ ...GLOBAL, language: 'vi' });
    expect(vi).toContain('12.500,50 USD');
    expect(vi).toContain('âm 850,75 USD');
    expect(vi).not.toMatch(VN_TERMS);
    expect(budgetAlertFactsText({ ...GLOBAL, currency: 'JPY', totalBudget: '1250000' })).toContain('1,250,000 JPY');
    expect(budgetAlertFactsText({ ...GLOBAL, currency: 'KWD', totalBudget: '1250.125' })).toContain('1,250.125 KWD');
  });

  it('names the payroll category in general terms in the AI-off text too', () => {
    expect(budgetAlertFallbackText(GLOBAL)).toContain('Payroll & Statutory Benefits (108.5%)');
    expect(budgetAlertFallbackText({ ...GLOBAL, language: 'vi' })).toContain('Lương & phúc lợi bắt buộc (108.5%)');
  });

  it('refuses a note that names the dong or the Vietnam insurance scheme', () => {
    const said = (sentence: string) => checkBudgetAlertSentence(GLOBAL, { sentence });
    expect(said('Payroll spend appears to exceed the monthly cap.').kind).toBe('sentence');
    expect(said('Payroll spend in dong appears to exceed the monthly cap.')).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(said('Payroll and BHXH spend appears to exceed the monthly cap.')).toEqual({ kind: 'none', code: 'REGIME' });
  });

  it('adds the currency and regime rules to the instructions only on Global books', () => {
    expect(budgetAlertInstructions('en', 'USD', 'us_gaap')).toContain('The books are kept in USD');
    expect(budgetAlertInstructions('en', 'USD', 'us_gaap')).toContain('international standard');
    expect(budgetAlertInstructions('en', 'VND', 'tt133')).toBe(budgetAlertInstructions('en'));
  });
});

describe('budget alert on Vietnam books', () => {
  it('is the same with VND given or left out, in dong and with BHXH', () => {
    const text = budgetAlertFactsText(VN);
    expect(text).toContain('Total budget: 50,000,000 dong, total actual: 46,000,000 dong');
    expect(text).toContain('Payroll & BHXH');
    expect(text).toContain('remaining minus 850,000 dong');
    expect(budgetAlertFactsText({ ...VN, currency: 'VND' })).toBe(text);
    expect(checkBudgetAlertSentence(VN, { sentence: 'Payroll and BHXH spend appears to exceed the monthly cap.' }).kind).toBe('sentence');
  });
});

const CANDIDATE = { documentId: '11111111-1111-4111-8111-111111111111', invoiceSeries: '', invoiceNumber: 'INV-77', total: '400.25' };
const INTL = { regime: 'ifrs_sme', advanceAccountCode: '1130', payableAccountCode: '2000' } as const;
const noteOn = (note: string, books?: Parameters<typeof validateAdvanceSettleProposal>[5], currency = 'USD') =>
  validateAdvanceSettleProposal([CANDIDATE], [CANDIDATE.documentId], note, '1000.00', currency, books).note;

describe('advance settlement on Global books', () => {
  it.each(['us_gaap', 'uk_gaap', 'ifrs_sme'] as const)('the %s prompt names the given codes and nothing of Vietnam books', (regime) => {
    const text = advanceSettleInstructions('en', { ...INTL, regime });
    expect(text).toContain('a small business. Given a staff member open advance (account 1130)');
    expect(text).toContain('accounts payable 2000');
    expect(text).not.toContain('small business in Vietnam');
    expect(text).not.toMatch(/\b(?:141|331)\b/);
  });

  it('names no account at all when an international regime comes without codes', () => {
    expect(advanceSettleInstructions('en', { regime: 'us_gaap' })).not.toMatch(/\d{3}/);
  });

  it('gives the books to the model call', async () => {
    let system = '';
    await proposeAdvanceSettleBatch(
      {
        partyName: 'Alex Doe',
        openBalance: '1000.00',
        oldestDate: null,
        currency: 'USD',
        language: 'en',
        candidates: [{ ...CANDIDATE, invoiceDate: '2026-10-02', supplierName: 'Paper Co', matchReason: 'uploader', summary: 'Paper' }],
        ...INTL,
      },
      {
        generator: async (args) => {
          system = args.system;
          return { text: '{"selectedIds":[],"note":""}' };
        },
      },
    );
    expect(system).toBe(advanceSettleInstructions('en', INTL));
  });

  it('keeps a note on the canonical codes and drops one on the Vietnam codes or in dong', () => {
    const kept = 'Invoice INV-77 fits the open advance on account 1130 and clears account 2000.';
    expect(noteOn(kept, { ...INTL, language: 'en' })).toBe(kept);
    expect(noteOn('Invoice INV-77 settles account 141.', { ...INTL, language: 'en' })).toBeNull();
    expect(noteOn('Hóa đơn INV-77 khớp với tài khoản 331.', { ...INTL, language: 'vi' })).toBeNull();
    expect(noteOn('The invoice in dong fits the open advance.', { ...INTL, language: 'en' })).toBeNull();
  });

  it.each([
    'Settles accounts 1130 and 331.',
    'This clears employee advances (141).',
    'Settles the 141 balance.',
    'Posts to account 1411.',
    'Dr 331/Cr 141 fits the advance.',
    'Khớp số dư TK: 3311.',
    'Fits under TT133 rules.',
  ])('drops "%s"', (note) => {
    expect(noteOn(note, { ...INTL, language: 'en' })).toBeNull();
  });

  it("keeps a candidate's own invoice number that looks like a Vietnam account", () => {
    const own = { ...CANDIDATE, invoiceNumber: '141' };
    const note = 'Invoice 141 fits the open advance.';
    expect(validateAdvanceSettleProposal([own], [own.documentId], note, '1000.00', 'USD', { ...INTL, language: 'en' }).note).toBe(note);
    expect(noteOn(note, { ...INTL, language: 'en' })).toBeNull();
  });

  it('does not read "hợp đồng" (a contract) as the currency', () => {
    const kept = 'Hóa đơn INV-77 khớp hợp đồng và nằm trong số dư tạm ứng.';
    expect(noteOn(kept, { ...INTL, language: 'vi' })).toBe(kept);
  });
});

describe('advance settlement on Vietnam books', () => {
  it('keeps its prompt and its note on 141 and 331', () => {
    const text = advanceSettleInstructions('vi');
    expect(text).toContain('a small business in Vietnam. Given a staff member open advance (account 141)');
    expect(text).not.toContain('international');
    expect(advanceSettleInstructions('vi', { regime: 'tt99', advanceAccountCode: '141', payableAccountCode: '331' })).toBe(text);
    const note = 'Hóa đơn khớp tài khoản 141 và 331.';
    expect(noteOn(note, undefined, 'VND')).toBe(note);
  });
});
