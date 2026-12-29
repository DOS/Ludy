// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for kernel wrapper explainPortalThreeWayBrief (Wave 36-2, #13684):
// zero-PII facts projection and kill-switch-before-cache guarantee.
import { describe, expect, it, vi } from 'vitest';
import type { PortalThreeWayReconciliation } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  buildPortalThreeWayBriefFacts,
  explainPortalThreeWayBrief,
  portalThreeWayBriefAi,
} from '../src/portal-three-way-ai.ts';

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

  it('checks kill-switch/reader-off BEFORE serving a cached AI response', async () => {
    const portalThreeWayBrief = vi.fn(async () => ({
      ai: 'used' as const,
      severity: 'critical' as const,
      summary: 'Kỳ 2026-11 nên ưu tiên rà soát 2 mục thiếu trên sổ và 1 mục lệch số tiền.',
      buckets: [],
      fallback: false,
      tainted: true,
    }));
    const ai = portalThreeWayBriefAi({ portalThreeWayBrief }, new DraftBudget());

    const first = await explainPortalThreeWayBrief(
      ai,
      'org-1',
      'user-1',
      baseReconciliation,
      'entity-1',
      'vi',
      () => 1_000,
    );
    expect(first.ai).toBe('used');
    expect(portalThreeWayBrief).toHaveBeenCalledTimes(1);

    // Cached hit when AI is enabled
    const cached = await explainPortalThreeWayBrief(
      ai,
      'org-1',
      'user-1',
      baseReconciliation,
      'entity-1',
      'vi',
      () => 2_000,
    );
    expect(cached.ai).toBe('used');
    expect(portalThreeWayBrief).toHaveBeenCalledTimes(1);

    // Kill switch engaged -> withKillSwitchOff passes reader: null with the SAME cache map.
    // Must immediately return deterministic fallback ('off'), NOT the cached AI prose.
    const killed = await explainPortalThreeWayBrief(
      { ...ai, reader: null },
      'org-1',
      'user-1',
      baseReconciliation,
      'entity-1',
      'vi',
      () => 3_000,
    );
    expect(killed.ai).toBe('off');
    expect(killed.fallback).toBe(true);
    expect(killed.tainted).toBe(false);
    expect(portalThreeWayBrief).toHaveBeenCalledTimes(1);
  });
});
