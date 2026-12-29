// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (Decision 7, Wave 36-2 #13684): kill-switch-before-cache guard for
// explainPortalThreeWayBrief. Keep this file self-contained: import only code under test.
import { describe, expect, it, vi } from 'vitest';
import type { PortalThreeWayReconciliation } from '@ludy/kernel-contract';
import { DraftBudget } from '../../src/ai-draft-limit.ts';
import {
  explainPortalThreeWayBrief,
  portalThreeWayBriefAi,
} from '../../src/portal-three-way-ai.ts';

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
  items: [],
  truncated: false,
};

describe('portal-three-way-ai kill-switch invariant (Wave 36-2, #13684)', () => {
  it('checks kill-switch/reader-off BEFORE serving a cached AI response', async () => {
    const portalThreeWayBrief = vi.fn(async () => ({
      ai: 'used' as const,
      severity: 'critical' as const,
      summary: 'Nên ưu tiên rà soát các mục thiếu trên sổ và lệch số tiền.',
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
