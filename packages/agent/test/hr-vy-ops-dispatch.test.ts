// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 40-4 Vy -> HR PDPL-safe operational dispatch planner (#13968).
// Covers: AI_FEATURES registration, PII/CCCD/salary/hr_contract scrubbing, deterministic AI-off fallback
// for all 4 monthly SME packs, unsafe LLM output rejection, and budget-exhaustion degradation.
import { describe, expect, it } from 'vitest';
import {
  AI_FEATURES,
  AI_FEATURE_KEYS,
  AiBudgetExhaustedError,
  buildHrVyOpsDispatchPlanPrompt,
  deterministicHrVyOpsPlanFallback,
  planHrVyOpsDispatch,
  sanitizeHrVyOpsTaskText,
  validateHrVyOpsDispatchPlanOutput,
  withAiScope,
  type AiMeter,
} from '../src/index.ts';

const FACTS = {
  taskText: 'Rà soát điểm chặn chốt lương tháng 2026-10',
  language: 'vi' as const,
  todayIso: '2026-10-31',
  defaultMonth: '2026-10',
};

describe('hr.vy_ops_dispatch planner & PDPL invariants (#13968)', () => {
  it('registers hr.vy_ops_dispatch under hr budget line', () => {
    expect(AI_FEATURES['hr.vy_ops_dispatch']).toBe('hr');
    expect(AI_FEATURE_KEYS).toContain('hr.vy_ops_dispatch');
  });

  it('scrubs emails, phones, CCCD/ID runs, salary amounts, stealth controls, and hr_contract hints', () => {
    const raw =
      'Check\u200B\u202E Nguyen Van A 0912345678 test@example.com CCCD 079099001234 base_wage 45.000.000 VND hr_contract';
    const scrubbed = sanitizeHrVyOpsTaskText(raw);
    expect(scrubbed).not.toMatch(/[\u200B\u202E]/);
    expect(scrubbed).not.toContain('0912345678');
    expect(scrubbed).not.toContain('test@example.com');
    expect(scrubbed).not.toContain('079099001234');
    expect(scrubbed).not.toContain('45.000.000');
    expect(scrubbed).not.toMatch(/hr_contract/i);
    expect(scrubbed).not.toMatch(/base_wage/i);

    const built = buildHrVyOpsDispatchPlanPrompt({ ...FACTS, taskText: raw });
    expect(built.system).toContain('untrusted data');
    expect(built.prompt).not.toContain('079099001234');
    expect(built.prompt).not.toContain('45.000.000');
  });

  it('routes all 4 SME packs deterministically when AI is off and rejects ambiguous prompts', () => {
    expect(deterministicHrVyOpsPlanFallback(FACTS).kind).toBe('payroll_close_readiness_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Kiểm tra thử việc và gia hạn hợp đồng trong 45 ngày tới',
      }),
    ).toMatchObject({ kind: 'probation_contract_renewal_pack', horizonDays: 45 });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check offboarding checklist gaps',
        language: 'en',
      }),
    ).toMatchObject({ kind: 'onboarding_offboarding_gaps_pack', journeyFilter: 'exit' });
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Triage pending leave and overtime requests',
        language: 'en',
      }).kind,
    ).toBe('attendance_approval_triage_pack');
    expect(
      deterministicHrVyOpsPlanFallback({
        ...FACTS,
        taskText: 'Check payroll close and leave requests together',
        language: 'en',
      }).kind,
    ).toBeNull();
  });

  it('rejects autonomous approve/terminate/send claims, ungrounded numbers, HTML, links, and em dashes', () => {
    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'attendance_approval_triage_pack',
          month: null,
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Da duyet toan bo don nghi phep.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'probation_contract_renewal_pack',
          month: null,
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Already terminated overdue employee.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'payroll_close_readiness_pack',
          month: '2026-10',
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'See https://evil.example <b>pay 500 trieu</b>',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });

    expect(
      validateHrVyOpsDispatchPlanOutput(
        {
          kind: 'payroll_close_readiness_pack',
          month: '2026-10',
          horizonDays: 30,
          journeyFilter: 'all',
          rationale: 'Chuan bi goi chot luong \u2014 khong tu duyet.',
        },
        FACTS,
      ),
    ).toEqual({ kind: 'refused', code: 'AI_OUTPUT_UNSAFE' });
  });

  it('meters calls under hr.vy_ops_dispatch and falls back safely on unsafe output and budget exhaustion', async () => {
    const recorded: string[] = [];
    const meter: AiMeter = {
      admit: async () => {},
      record: async (call) => {
        recorded.push(call.feature);
      },
    };

    const unsafe = await withAiScope({ orgId: 'org-test', meter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => ({
            output: {
              kind: 'attendance_approval_triage_pack',
              month: null,
              horizonDays: 30,
              journeyFilter: 'all',
              rationale: 'Will auto approve leave requests now.',
            },
            usage: { inputTokens: 60, outputTokens: 20 },
          }),
        },
        FACTS,
      ),
    );
    expect(recorded).toEqual(['hr.vy_ops_dispatch']);
    expect(unsafe.ai).toBe('failed');
    expect(unsafe.fallback).toBe(true);
    expect(unsafe.tainted).toBe(false);

    const budgetMeter: AiMeter = {
      admit: async () => {
        throw new AiBudgetExhaustedError('module', null);
      },
      record: async () => {},
    };
    const overBudget = await withAiScope({ orgId: 'org-test', meter: budgetMeter }, () =>
      planHrVyOpsDispatch(
        {
          generator: async () => {
            throw new Error('should not call model');
          },
        },
        FACTS,
      ),
    );
    expect(overBudget.ai).toBe('budget');
    expect(overBudget.fallback).toBe(true);
    expect(overBudget.plan.kind).toBe('payroll_close_readiness_pack');
  });
});
