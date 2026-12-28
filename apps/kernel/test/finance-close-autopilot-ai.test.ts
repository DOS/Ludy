// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for explainCloseAutopilotBrief short-circuiting on locked months and closed years (#13514).
import { describe, expect, it, vi } from 'vitest';
import type { FinanceCloseAutopilotPreviewResult } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { closeAutopilotBriefAi, explainCloseAutopilotBrief } from '../src/finance-close-autopilot-ai.ts';

const basePreview: FinanceCloseAutopilotPreviewResult = {
  packVersion: 'v1',
  packKey: 'close-autopilot:v1:0190a000-0000-7000-8000-0000000000e1:2026-11',
  month: '2026-11',
  legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
  regime: 'tt133',
  currency: 'VND',
  periodLocked: false,
  yearClosed: false,
  lockedThrough: null,
  monthOver: true,
  totalSteps: 1,
  limit: 50,
  offset: 0,
  hasMore: false,
  readyToLock: false,
  canPrepare: false,
  summary: {
    actionNeededCount: 1,
    blockedCount: 0,
    draftEligibleCount: 1,
    pendingApprovalCount: 0,
    totalOpenItems: 2,
    totalEstimatedAmount: '500000',
  },
  steps: [
    {
      key: 'recurring_expenses',
      status: 'action_needed',
      count: 2,
      totalAmount: '500000',
      currency: 'VND',
      accountCodes: ['6422', '331'],
      eligibleForDraft: true,
      alreadyPreparedCount: 0,
      pendingProposalIds: [],
      blockerCode: null,
      details: 'Recurring items open.',
    },
  ],
};

describe('explainCloseAutopilotBrief (#13514)', () => {
  it('short-circuits without calling the model or consuming draft budget when periodLocked is true', async () => {
    const closeAutopilotBrief = vi.fn(async () => ({
      ai: 'used' as const,
      summary: 'should not be called',
      topSteps: [],
      fallback: false,
      tainted: true,
    }));
    const budget = new DraftBudget();
    const takeSpy = vi.spyOn(budget, 'take');
    const ai = closeAutopilotBriefAi({ closeAutopilotBrief }, budget);

    const res = await explainCloseAutopilotBrief(
      ai,
      'org-1',
      'user-1',
      { ...basePreview, periodLocked: true },
      'en',
    );
    expect(res.ai).toBe('quiet');
    expect(res.fallback).toBe(true);
    expect(res.topSteps).toEqual([]);
    expect(res.summary).toContain('locked');
    expect(closeAutopilotBrief).not.toHaveBeenCalled();
    expect(takeSpy).not.toHaveBeenCalled();
  });

  it('short-circuits without calling the model or consuming draft budget when yearClosed is true', async () => {
    const closeAutopilotBrief = vi.fn(async () => ({
      ai: 'used' as const,
      summary: 'should not be called',
      topSteps: [],
      fallback: false,
      tainted: true,
    }));
    const budget = new DraftBudget();
    const takeSpy = vi.spyOn(budget, 'take');
    const ai = closeAutopilotBriefAi({ closeAutopilotBrief }, budget);

    const res = await explainCloseAutopilotBrief(
      ai,
      'org-1',
      'user-1',
      { ...basePreview, yearClosed: true },
      'vi',
    );
    expect(res.ai).toBe('quiet');
    expect(res.fallback).toBe(true);
    expect(res.topSteps).toEqual([]);
    expect(res.summary).toContain('đã đóng sổ');
    expect(closeAutopilotBrief).not.toHaveBeenCalled();
    expect(takeSpy).not.toHaveBeenCalled();
  });
});
