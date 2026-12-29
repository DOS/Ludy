// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Flows Wave 37-1 budget alert AI worker integration (#13751):
// - Calls budgetAlertReader.budgetAlertSentence with aggregate-only zero-PII BudgetAlertFacts
// - Records tokensIn/tokensOut and sets taintedOutput=true on ai_executed
// - Falls back deterministically to % threshold alert when AI is off, kill-switched, budget-exhausted, or refused
import { describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, type AiMeter, type BudgetAlertFacts } from '@ludy/agent';
import type { FlowAiPreflightResult } from '@ludy/kernel';
import type { Runtime } from '@ludy/kernel-runtime';
import { runAutomationFlowAiJob, type AutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';

const ORG_ID = '01900000-0000-7000-8000-000000000001';
const FLOW_ID = '01900000-0000-7000-8000-000000000010';
const RUN_ID = '01900000-0000-7000-8000-000000000020';
const EVENT_ID = '01900000-0000-7000-8000-000000000100';

const BASE_JOB: AutomationFlowAiJob = {
  orgId: ORG_ID,
  flowId: FLOW_ID,
  runId: RUN_ID,
  stepIndex: 0,
  idempotencyKey: `sched:${FLOW_ID}:ba:entity:2026-12:ads:t80`,
  triggerEventId: EVENT_ID,
  triggerEventType: 'finance.expense_budget.threshold_crossed',
  rawPayload: {},
};

function makePreflight(overrides: Partial<Extract<FlowAiPreflightResult, { proceed: true }>> = {}): FlowAiPreflightResult {
  return {
    proceed: true,
    flowId: FLOW_ID,
    runId: RUN_ID,
    stepIndex: 0,
    stepId: 'summarize_budget_alert',
    actionType: 'ai.summarize',
    idempotencyKey: BASE_JOB.idempotencyKey,
    triggerEventId: EVENT_ID,
    triggerEventType: 'finance.expense_budget.threshold_crossed',
    onAiUnavailable: 'use_deterministic_fallback',
    killSwitchBlocked: false,
    killSwitchLevel: null,
    entitlementBlocked: false,
    confidentialBlocked: false,
    autoDraftBlocked: false,
    fallbackTainted: false,
    effectiveModule: 'finance',
    resolvedAgentId: null,
    sourceMessageSeq: null,
    claimStartedAt: '2026-12-29T10:00:00.000Z',
    request: {
      kind: 'ai.summarize',
      language: 'vi',
      sourceText: 'Expense budget category ads reached 85% (warning, threshold 80%) for 2026-12.',
      facts: {
        'budget.month': '2026-12',
        'budget.regime': 'tt133',
        'budget.currency': 'VND',
        'budget.category': 'ads',
        'budget.status': 'warning',
        'budget.threshold': 80,
        'budget.warningPct': 80,
        'budget.percentUsed': 85,
        'budget.budgetAmount': '10000000',
        'budget.actualAmount': '8500000',
        'budget.remainingAmount': '1500000',
        'budget.totalBudget': '50000000',
        'budget.totalActual': '32000000',
        'party.name': 'Must Never Reach Model',
        'party.taxCode': '0123456789',
        'recurring.label': 'Secret Landlord',
      },
    },
    ...overrides,
  };
}

const STUB_METER: AiMeter = {
  checkBudget: async () => undefined,
  record: async () => '01900000-0000-7000-8000-000000000999',
};

describe('runAutomationFlowAiJob finance.expense_budget.threshold_crossed (#13751)', () => {
  it('calls budgetAlertReader with strictly zero-PII aggregate facts and records token usage', async () => {
    let seenFacts: BudgetAlertFacts | null = null;
    const execute = vi.fn(async (cmd: string) => {
      if (cmd === 'kernel.flow.ai_preflight') return makePreflight();
      return { resume: true, flowId: FLOW_ID, idempotencyKey: BASE_JOB.idempotencyKey, triggerEventId: EVENT_ID, triggerEventType: BASE_JOB.triggerEventType };
    });
    const budgetAlertSentence = vi.fn(async (facts: BudgetAlertFacts, onUsage?: (u: { inputTokens: number; outputTokens: number }) => void) => {
      seenFacts = facts;
      onUsage?.({ inputTokens: 34, outputTokens: 18 });
      return {
        kind: 'sentence' as const,
        text: 'Nhóm chi phí quảng cáo có dấu hiệu tiệm cận hạn mức ngân sách tháng.',
      };
    });

    const res = await runAutomationFlowAiJob(
      {
        runtime: { execute } as unknown as Runtime,
        flowAiRunner: { executeStep: vi.fn(), budgetAlertSentence },
        aiMeter: STUB_METER,
      },
      BASE_JOB,
    );

    expect(res.resume).toBe(true);
    expect(res.executionMode).toBe('ai_executed');
    expect(budgetAlertSentence).toHaveBeenCalledTimes(1);
    expect(seenFacts).toEqual({
      language: 'vi',
      month: '2026-12',
      regime: 'tt133',
      currency: 'VND',
      totalBudget: '50000000',
      totalActual: '32000000',
      flaggedCategories: [
        {
          category: 'ads',
          status: 'warning',
          percentUsed: '85.0',
          remaining: '1500000',
          warningPct: 80,
        },
      ],
    });
    expect(JSON.stringify(seenFacts)).not.toContain('Must Never Reach Model');
    expect(JSON.stringify(seenFacts)).not.toContain('0123456789');
    expect(JSON.stringify(seenFacts)).not.toContain('Secret Landlord');

    expect(execute).toHaveBeenCalledWith(
      'kernel.flow.record_ai_step',
      expect.objectContaining({
        executionMode: 'ai_executed',
        status: 'succeeded',
        taintedOutput: true,
        tokensIn: 34,
        tokensOut: 18,
        outputSummary: {
          summary: 'Nhóm chi phí quảng cáo có dấu hiệu tiệm cận hạn mức ngân sách tháng.',
        },
      }),
      expect.anything(),
    );
  });

  it('degrades deterministically to % threshold alert when AI is off, kill-switched, budget-exhausted, or refused', async () => {
    const cases: Array<{
      name: string;
      preflight: FlowAiPreflightResult;
      reader: { budgetAlertSentence: (f: BudgetAlertFacts) => Promise<{ kind: 'none'; code: 'PROMISE' }> } | null;
      expectedCode: string;
    }> = [
      { name: 'AI off', preflight: makePreflight(), reader: null, expectedCode: 'AI_OFF' },
      {
        name: 'kill switch',
        preflight: makePreflight({ killSwitchBlocked: true, killSwitchLevel: 'org' }),
        reader: { budgetAlertSentence: vi.fn() },
        expectedCode: 'AI_KILL_SWITCH',
      },
      {
        name: 'budget exhausted',
        preflight: makePreflight(),
        reader: {
          budgetAlertSentence: vi.fn(async () => {
            throw new AiBudgetExhaustedError('org', 'monthly', '100', '100');
          }),
        },
        expectedCode: 'AI_BUDGET_EXHAUSTED',
      },
      {
        name: 'guard refusal',
        preflight: makePreflight(),
        reader: {
          budgetAlertSentence: vi.fn(async () => ({ kind: 'none' as const, code: 'PROMISE' as const })),
        },
        expectedCode: 'BUDGET_ALERT_PROMISE',
      },
    ];

    for (const tc of cases) {
      const execute = vi.fn(async (cmd: string) => {
        if (cmd === 'kernel.flow.ai_preflight') return tc.preflight;
        return { resume: true, flowId: FLOW_ID, idempotencyKey: BASE_JOB.idempotencyKey, triggerEventId: EVENT_ID, triggerEventType: BASE_JOB.triggerEventType };
      });
      const res = await runAutomationFlowAiJob(
        {
          runtime: { execute } as unknown as Runtime,
          flowAiRunner: tc.reader ? { executeStep: vi.fn(), budgetAlertSentence: tc.reader.budgetAlertSentence } : null,
          aiMeter: STUB_METER,
        },
        BASE_JOB,
      );
      expect(res.executionMode, tc.name).toBe('ai_fallback');
      expect(res.reasonCode, tc.name).toBe(tc.expectedCode);
      expect(execute, tc.name).toHaveBeenCalledWith(
        'kernel.flow.record_ai_step',
        expect.objectContaining({
          executionMode: 'ai_fallback',
          status: 'succeeded',
          taintedOutput: false,
          errorCode: tc.expectedCode,
          outputSummary: {
            summary: '1 nhóm chi phí chạm từ 80% ngân sách tháng: Quảng cáo & Marketing (85.0%).',
          },
        }),
        expect.anything(),
      );
    }
  });

  it('honors custom fallbackText on queued budget alert runs when AI is unavailable', async () => {
    const customPreflight = makePreflight();
    const requestWithFallback =
      customPreflight.proceed && customPreflight.request.kind === 'ai.summarize'
        ? { ...customPreflight, request: { ...customPreflight.request, fallbackText: 'Cảnh báo tùy chỉnh cho kế toán.' } }
        : customPreflight;
    const execute = vi.fn(async (cmd: string) => {
      if (cmd === 'kernel.flow.ai_preflight') return requestWithFallback;
      return { resume: true, flowId: FLOW_ID, idempotencyKey: BASE_JOB.idempotencyKey, triggerEventId: EVENT_ID, triggerEventType: BASE_JOB.triggerEventType };
    });

    const res = await runAutomationFlowAiJob(
      { runtime: { execute } as unknown as Runtime, flowAiRunner: null, aiMeter: STUB_METER },
      BASE_JOB,
    );
    expect(res.executionMode).toBe('ai_fallback');
    expect(execute).toHaveBeenCalledWith(
      'kernel.flow.record_ai_step',
      expect.objectContaining({
        executionMode: 'ai_fallback',
        status: 'succeeded',
        outputSummary: {
          summary: 'Cảnh báo tùy chỉnh cho kế toán.',
        },
      }),
      expect.anything(),
    );
  });
});
