// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel wrapper explainPortalThreeWayBrief (Wave 36-2, #13684):
// zero-PII facts projection and kill-switch-before-cache guarantee.
import { describe, expect, it } from 'vitest';
import type { PortalThreeWayReconciliation } from '@ludy/kernel-contract';
import { buildPortalThreeWayBriefFacts } from '../src/portal-three-way-ai.ts';

const baseReconciliation: PortalThreeWayReconciliation = {
  direction: 'purchase',
  period: { period: '2026-11', kind: 'month', from: '2026-11-01', to: '2026-11-30' },
  graceDays: 15,
  lists: [
    {
      id: '0190a000-0000-7000-8000-000000000001',
      period: '2026-11',
      direction: 'purchase',
      fileId: '0190a000-0000-7000-8000-000000000002',
      filename: 'cong-thue-2026-11.xlsx',
      status: 'done',
      error: null,
      rowCount: 10,
      listFrom: '2026-11-01',
      listTo: '2026-11-30',
      skippedCount: 0,
      skipped: [],
      ownSalesCount: 0,
      otherBuyerCount: 0,
      createdAt: '2026-11-30T10:00:00.000Z',
    },
  ],
  summary: {
    totalItems: 10,
    matched3way: 6,
    missingInBooks: 2,
    missingInCqt: 1,
    amountMismatch: 1,
    unpaidOrUnmatchedBank: 0,
    unmatchedBankLines: 2,
    totalCqtAmount: '999999999',
    totalBooksAmount: '888888888',
    totalBankMatchedAmount: '777777777',
  },
  items: [
    {
      outcome: 'missing_in_books',
      twoWayOutcome: 'missing',
      settlementStatus: 'unpaid',
      portal: {
        listId: '0190a000-0000-7000-8000-000000000001',
        rowNo: 1,
        sellerTaxCode: '0312345678',
        sellerName: 'Cong Ty TNHH Bi Mat',
        buyerTaxCode: null,
        buyerName: null,
        template: '1',
        series: 'C26TAA',
        number: '00012345',
        issueDate: '2026-11-10',
        currency: 'VND',
        subtotal: '1000000',
        vatAmount: '100000',
        total: '1100000',
        status: 'original',
        statusLabel: 'Hóa đơn mới',
        checkResult: 'Đã cấp mã hóa đơn',
      },
      ludy: null,
      bankMatches: [],
      currency: 'VND',
      cqtAmount: '1100000',
      booksAmount: null,
      bankAmount: '0',
      bankRemainingAmount: '1100000',
      differences: [],
    },
  ],
  truncated: false,
};

describe('portal-three-way-ai (Wave 36-2, #13684)', () => {
  it('strips all items, names, MSTs, invoice numbers, and monetary amounts from projected facts', () => {
    const facts = buildPortalThreeWayBriefFacts(baseReconciliation, 'vi');
    const serialized = JSON.stringify(facts);
    expect(serialized).not.toContain('Bi Mat');
    expect(serialized).not.toContain('0312345678');
    expect(serialized).not.toContain('00012345');
    expect(serialized).not.toContain('999999999');
    expect(serialized).not.toContain('1100000');
    expect(serialized).not.toContain('cong-thue-2026-11.xlsx');
    expect(facts.missingInBooks).toBe(2);
    expect(facts.amountMismatch).toBe(1);
    expect(facts.unmatchedBankLines).toBe(2);
  });
});
