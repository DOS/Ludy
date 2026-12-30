// SPDX-License-Identifier: AGPL-3.0-only
// Kernel unit tests for Wave 39-3 variance memo AI adapter (Refs #13831):
// covers every aiState ('skipped', 'used' + cache hit, 'off' / kill-switch bypassing warm cache,
// 'budget', 'busy', and 'failed').
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError } from '@ludy/agent';
import type { VarianceMemoResult } from '@ludy/mod-finance';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import {
  VARIANCE_MEMO_AI_FAIL_KEEP_MS,
  enrichVarianceMemoWithAi,
  varianceMemoAi,
} from '../src/finance-close-intelligence-ai.ts';

const ORG_ID = '00000000-0000-4000-8000-000000000001';
const USER_ID = '00000000-0000-4000-8000-000000000002';

function makeMemo(overrides: Partial<VarianceMemoResult> = {}): VarianceMemoResult {
  return {
    period: '2026-11',
    legalEntityId: '00000000-0000-4000-8000-000000000003',
    currency: 'VND',
    status: 'ok',
    hasData: true,
    source: 'deterministic',
    headlineVi: 'Ghi nhận 1 chênh lệch trọng yếu kỳ 2026-11',
    headlineEn: 'Detected 1 material variance for 2026-11',
    summaryVi: 'Cần rà soát chênh lệch 6.000.000 VND trước khi khóa sổ.',
    summaryEn: 'Please review the 6,000,000 VND variance before closing.',
    items: [],
    taxGlItems: [],
    fluxItems: [],
    missingSources: [],
    counts: { material: 1, moderate: 0, aligned: 0, zeroBaseline: 0, missingSource: 0, total: 1 },
    textVi: 'text vi',
    textEn: 'text en',
    markdownVi: 'md vi',
    markdownEn: 'md en',
    allowedNumericTokens: ['6000000'],
    payloadSha256: 'c'.repeat(64),
    ...overrides,
  };
}

describe('enrichVarianceMemoWithAi', () => {
  it('skips AI when includeAiDraft is false or org has no_data', async () => {
    const draftProse = vi.fn();
    const ai = varianceMemoAi({ draftProse }, new DraftBudget());

    const skipped = await enrichVarianceMemoWithAi(ai, ORG_ID, USER_ID, makeMemo(), false, 'vi');
    expect(skipped.aiState).toBe('skipped');
    expect(skipped.aiFallback).toBe(true);
    expect(skipped.aiProse).toBeNull();

    const empty = await enrichVarianceMemoWithAi(ai, ORG_ID, USER_ID, makeMemo({ hasData: false, status: 'no_data' }), true, 'vi');
    expect(empty.aiState).toBe('skipped');
    expect(empty.aiFallback).toBe(true);
    expect(draftProse).not.toHaveBeenCalled();
  });

  it('caches live AI output and bypasses warm cache when kill-switch sets reader: null', async () => {
    const draftProse = vi.fn(async () => ({
      kind: 'prose' as const,
      prose: 'Cần rà soát chênh lệch 6.000.000 VND trước khi khóa sổ.',
    }));
    const liveAi = varianceMemoAi({ draftProse }, new DraftBudget());
    const memo = makeMemo();

    const first = await enrichVarianceMemoWithAi(liveAi, ORG_ID, USER_ID, memo, true, 'vi', () => 1_000);
    expect(first.aiState).toBe('used');
    expect(first.aiFallback).toBe(false);
    expect(draftProse).toHaveBeenCalledTimes(1);

    const second = await enrichVarianceMemoWithAi(liveAi, ORG_ID, USER_ID, memo, true, 'vi', () => 2_000);
    expect(second.aiState).toBe('used');
    expect(draftProse).toHaveBeenCalledTimes(1);

    // Kill-switch passes reader: null -> must NOT serve cached AI prose
    const stopped = await enrichVarianceMemoWithAi({ ...liveAi, reader: null }, ORG_ID, USER_ID, memo, true, 'vi', () => 3_000);
    expect(stopped.aiState).toBe('off');
    expect(stopped.aiFallback).toBe(true);
    expect(stopped.aiProse).toContain('Tổng hợp kỳ 2026-11');
    expect(stopped.aiProse).toContain('1 trọng yếu');
  });

  it('degrades deterministically on budget, busy, and failed AI states', async () => {
    const memo = makeMemo();

    const budgetAi = varianceMemoAi(
      { draftProse: async () => { throw new AiBudgetExhaustedError('org', null); } },
      new DraftBudget(),
    );
    const budgetOut = await enrichVarianceMemoWithAi(budgetAi, ORG_ID, USER_ID, memo, true, 'vi');
    expect(budgetOut.aiState).toBe('budget');
    expect(budgetOut.aiFallback).toBe(true);

    const busyBudget = {
      take: () => ({ allowed: false as const, retryAfterSeconds: 5, reason: 'busy' as const }),
    } as unknown as DraftBudget;
    const busyAi = varianceMemoAi(
      { draftProse: async () => ({ kind: 'prose' as const, prose: 'nope' }) },
      busyBudget,
    );
    const busyOut = await enrichVarianceMemoWithAi(busyAi, ORG_ID, USER_ID, memo, true, 'vi');
    expect(busyOut.aiState).toBe('busy');
    expect(busyOut.aiFallback).toBe(true);

    const failedAi = varianceMemoAi(
      { draftProse: async () => ({ kind: 'none' as const, code: 'UNGROUNDED_NUMBER' as const }) },
      new DraftBudget(),
    );
    const failedOut = await enrichVarianceMemoWithAi(failedAi, ORG_ID, USER_ID, memo, true, 'vi');
    expect(failedOut.aiState).toBe('failed');
    expect(failedOut.aiFallback).toBe(true);
    expect(failedOut.aiProse).toContain('Tổng hợp kỳ 2026-11');
    expect(failedOut.aiProse).toContain('1 trọng yếu');
  });

  it('never forwards legal-entity names from memo.summary when no material or moderate variance exists', async () => {
    const draftProse = vi.fn(async (facts) => {
      expect(facts.deterministicSummary).not.toContain('Nguyen Van A');
      expect(facts.deterministicSummary).toContain('Tổng hợp kỳ 2026-11');
      return { kind: 'prose' as const, prose: facts.deterministicSummary };
    });
    const ai = varianceMemoAi({ draftProse }, new DraftBudget());
    const cleanMemo = makeMemo({
      counts: { material: 0, moderate: 0, aligned: 3, zeroBaseline: 0, missingSource: 0, total: 3 },
      summaryVi: 'Hộ kinh doanh Nguyen Van A: số liệu khớp.',
      summaryEn: 'Household Nguyen Van A: figures align.',
    });

    const out = await enrichVarianceMemoWithAi(ai, ORG_ID, USER_ID, cleanMemo, true, 'vi');
    expect(out.aiState).toBe('used');
    expect(out.aiProse).not.toContain('Nguyen Van A');
    expect(draftProse).toHaveBeenCalledTimes(1);
  });

  it('caches non-budget thrown AI errors for 5 min and retries after expiry without caching budget errors', async () => {
    const memo = makeMemo();
    let shouldFail = true;
    const draftProse = vi.fn(async () => {
      if (shouldFail) throw new Error('upstream timeout');
      return { kind: 'prose' as const, prose: 'Phục hồi sau lỗi tạm thời.' };
    });
    const ai = varianceMemoAi({ draftProse }, new DraftBudget());

    const first = await enrichVarianceMemoWithAi(ai, ORG_ID, USER_ID, memo, true, 'vi', () => 10_000);
    expect(first.aiState).toBe('failed');
    expect(first.aiFallback).toBe(true);
    expect(draftProse).toHaveBeenCalledTimes(1);

    // Within 5-minute TTL -> served from negative cache without re-invoking reader
    const cached = await enrichVarianceMemoWithAi(
      ai,
      ORG_ID,
      USER_ID,
      memo,
      true,
      'vi',
      () => 10_000 + VARIANCE_MEMO_AI_FAIL_KEEP_MS - 1,
    );
    expect(cached.aiState).toBe('failed');
    expect(cached.aiFallback).toBe(true);
    expect(draftProse).toHaveBeenCalledTimes(1);

    // Kill-switch still bypasses cached failure
    const stopped = await enrichVarianceMemoWithAi(
      { ...ai, reader: null },
      ORG_ID,
      USER_ID,
      memo,
      true,
      'vi',
      () => 11_000,
    );
    expect(stopped.aiState).toBe('off');
    expect(stopped.aiFallback).toBe(true);

    // After 5-minute TTL -> retries reader and caches success
    shouldFail = false;
    const retried = await enrichVarianceMemoWithAi(
      ai,
      ORG_ID,
      USER_ID,
      memo,
      true,
      'vi',
      () => 10_000 + VARIANCE_MEMO_AI_FAIL_KEEP_MS,
    );
    expect(retried.aiState).toBe('used');
    expect(retried.aiFallback).toBe(false);
    expect(retried.aiProse).toBe('Phục hồi sau lỗi tạm thời.');
    expect(draftProse).toHaveBeenCalledTimes(2);

    // Budget errors are NOT cached
    const budgetDraft = vi
      .fn<() => Promise<{ kind: 'prose'; prose: string }>>()
      .mockRejectedValueOnce(new AiBudgetExhaustedError('org', null))
      .mockResolvedValueOnce({ kind: 'prose', prose: 'Sau khi có ngân sách.' });
    const budgetAi = varianceMemoAi({ draftProse: budgetDraft }, new DraftBudget());
    const b1 = await enrichVarianceMemoWithAi(budgetAi, ORG_ID, USER_ID, memo, true, 'vi', () => 20_000);
    expect(b1.aiState).toBe('budget');
    const b2 = await enrichVarianceMemoWithAi(budgetAi, ORG_ID, USER_ID, memo, true, 'vi', () => 21_000);
    expect(b2.aiState).toBe('used');
    expect(budgetDraft).toHaveBeenCalledTimes(2);
  });
});
