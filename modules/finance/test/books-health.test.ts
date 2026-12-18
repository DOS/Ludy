// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { computeBooksHealth } from '../src/books-health.ts';

describe('computeBooksHealth', () => {
  it('returns healthy when all signals are 0', () => {
    const result = computeBooksHealth({
      unmatchedBankLines: 0,
      missingPurchaseInvoices: 0,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    });
    expect(result.score).toBe(100);
    expect(result.band).toBe('healthy');
    expect(result.purchasePeriod).toBeNull();
    expect(result.priorityHint.topKey).toBeNull();
  });

  it('deducts weight and sets priority for missing purchase invoices', () => {
    const result = computeBooksHealth({
      unmatchedBankLines: 0,
      missingPurchaseInvoices: 2, // < 6 is warning
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    });
    expect(result.score).toBe(70);
    expect(result.band).toBe('attention');
    expect(result.priorityHint.topKey).toBe('missing_purchase_invoices');
  });

  it('sets critical severity when count > 5', () => {
    const result = computeBooksHealth({
      unmatchedBankLines: 6,
      missingPurchaseInvoices: 0,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    });
    expect(result.score).toBe(80); // 100 - 20
    expect(result.band).toBe('attention');
    expect(result.items.find(i => i.key === 'unmatched_bank_lines')?.severity).toBe('critical');
  });

  it('returns english locale text', () => {
    const result = computeBooksHealth({
      unmatchedBankLines: 0,
      missingPurchaseInvoices: 2,
      pendingProposals: 0,
      taxRiskBlockers: 0,
      monthCloseReadiness: 0,
    }, 'en');
    expect(result.priorityHint.text).toBe('Prioritize adding missing purchase invoices.');
  });
});
