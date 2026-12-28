// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 31-3 Vy -> Ly dispatch planner & orchestrator (#13376):
// - Registers finance.vy_ly_dispatch under the finance AI budget line.
// - Works 100% deterministically with AI off.
// - Meters LLM calls and degrades safely on AiBudgetExhaustedError or unsafe outputs.
// - Fails closed before any LLM call or write when Ly is unhired/disabled.
// - Respects the 4-level finance kill switch (skips LLM call).
import { describe, expect, it, vi } from 'vitest';
import {
  LY_OPS_TOOL_NAMES,
  VY_LY_DISPATCH_COMMAND,
  VY_LY_READINESS_QUERY,
} from '@ludy/kernel-contract';
import {
  AI_FEATURES,
  AiBudgetExhaustedError,
  deterministicVyLyDispatchPlanFallback,
  orchestrateVyToLyDispatch,
  planVyToLyDispatch,
  withAiScope,
  type AiUsageSink,
  type VyLyDispatchRuntimePort,
} from '../src/index.ts';

const FACTS = {
  taskText: 'Nho Ly lap goi nhap chot so thang 2026-10',
  language: 'vi' as const,
  todayIso: '2026-10-31',
  defaultMonth: '2026-10',
  currency: 'VND',
};

const ACTIVE_READINESS = {
  coworkerKey: 'finance' as const,
  readiness: 'active' as const,
  appEnabled: true,
  billingEntitled: true,
  killSwitched: false,
  actionHintVi: 'ok',
  actionHintEn: 'ok',
  readTools: [...LY_OPS_TOOL_NAMES],
};

describe('Wave 31-3 Vy -> Ly dispatch planner & orchestrator (#13376)', () => {
  it('registers finance.vy_ly_dispatch under the finance AI budget line', () => {
    expect(AI_FEATURES['finance.vy_ly_dispatch']).toBe('finance');
  });

  it('classifies all 3 draft-only dispatch kinds deterministically with AI off', () => {
    expect(deterministicVyLyDispatchPlanFallback(FACTS).kind).toBe('month_end_close_pack');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Soan nhap nhac no khach hang qua han 131',
      }).kind,
    ).toBe('ar_reminder_drafts');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Tao ban nhap lo chi nha cung cap 331',
      }).kind,
    ).toBe('ap_payout_batch_draft');
    expect(
      deterministicVyLyDispatchPlanFallback({
        ...FACTS,
        taskText: 'Ke mot cau chuyen vui',
      }).kind,
    ).toBeNull();
  });

  it('falls back deterministically when AI config is null', async () => {
    const res = await planVyToLyDispatch({ config: null }, FACTS);
    expect(res.ai).toBe('off');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(res.plan.kind).toBe('month_end_close_pack');
    expect(res.plan.month).toBe('2026-10');
  });

  it('meters valid LLM plan calls and marks them tainted', async () => {
    const seen: string[] = [];
    const sink: AiUsageSink = {
      record: async (entry) => {
        seen.push(entry.feature);
      },
      checkBudget: async () => true,
    };
    const res = await withAiScope({ orgId: 'org-1', meter: sink }, () =>
      planVyToLyDispatch(
        {
          config: null,
          sink,
          generator: async () => ({
            output: {
              kind: 'ar_reminder_drafts',
              month: null,
              stage: 'overdue',
              readTools: ['ly_receivables_aging'],
              rationale: 'Tao ban nhap nhac thu no qua han cho nguoi duyet.',
            },
            usage: { inputTokens: 120, outputTokens: 45 },
          }),
        },
        { ...FACTS, taskText: 'Nhac no 131' },
      ),
    );
    expect(seen).toEqual(['finance.vy_ly_dispatch']);
    expect(res.ai).toBe('used');
    expect(res.tainted).toBe(true);
    expect(res.plan.kind).toBe('ar_reminder_drafts');
  });

  it('degrades to deterministic fallback on AiBudgetExhaustedError', async () => {
    const res = await planVyToLyDispatch(
      {
        config: null,
        generator: async () => {
          throw new AiBudgetExhaustedError('org-1');
        },
      },
      FACTS,
    );
    expect(res.ai).toBe('budget');
    expect(res.fallback).toBe(true);
    expect(res.tainted).toBe(false);
    expect(res.plan.kind).toBe('month_end_close_pack');
  });

  it('fails closed before calling LLM or dispatch command when Ly is unhired', async () => {
    const generator = vi.fn();
    const execute = vi.fn();
    const runtime: VyLyDispatchRuntimePort = {
      query: vi.fn(async (name: string) => {
        if (name === VY_LY_READINESS_QUERY) {
          return {
            ...ACTIVE_READINESS,
            readiness: 'unhired',
            billingEntitled: false,
            readTools: [],
          };
        }
        throw new Error(`unexpected ${name}`);
      }),
      execute,
    };

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator },
      {
        taskText: FACTS.taskText,
        idempotencyKey: 'vy-ly-dispatch-key-01',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(out.status).toBe('unhired');
    expect(out.dispatched).toBe(false);
    expect(generator).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('skips LLM call under kill switch while keeping deterministic dispatch available', async () => {
    const generator = vi.fn();
    const execute = vi.fn(async () => ({
      kind: 'month_end_close_pack',
      status: 'prepared',
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'vy-ly-dispatch-key-02',
      packKey: 'close-autopilot:v1:22222222-2222-4222-8222-222222222222:2026-10',
      currency: 'VND',
      itemCount: 1,
      totalAmount: '500000',
      createdProposalIds: ['33333333-3333-4333-8333-333333333333'],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: false,
    }));
    const runtime: VyLyDispatchRuntimePort = {
      query: vi.fn(async () => ({ ...ACTIVE_READINESS, killSwitched: true })),
      execute,
    };

    const out = await orchestrateVyToLyDispatch(
      { runtime, config: null, generator },
      {
        taskText: FACTS.taskText,
        idempotencyKey: 'vy-ly-dispatch-key-02',
        todayIso: FACTS.todayIso,
        defaultMonth: FACTS.defaultMonth,
      },
    );
    expect(out.status).toBe('prepared');
    expect(out.dispatched).toBe(true);
    if (out.dispatched) {
      expect(out.killSwitched).toBe(true);
      expect(out.ai).toBe('off');
    }
    expect(generator).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledWith(
      VY_LY_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'month_end_close_pack',
        month: '2026-10',
        idempotencyKey: 'vy-ly-dispatch-key-02',
      }),
      'vy-ly-dispatch-key-02',
    );
  });
});
