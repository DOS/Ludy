// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for runSignVyOpsDispatchRpc (#14017):
// - Verifies free-text retries keep identical command input (constant taintedAiInput) even when
//   AI outcome flips from 'used' to 'failed' so Runtime idempotency hashing never throws IDEMPOTENCY_MISMATCH.
// - Verifies unmatched/ambiguous prompts skip DraftBudget.take().
import { describe, expect, it } from 'vitest';
import type { AiMeter, SignVyOpsPlanResponse } from '@ludy/agent';
import type { SignVyOpsDispatchResult, SignVyOpsReadinessResult } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { runSignVyOpsDispatchRpc, signVyOpsAi } from '../src/sign-vy-ops-dispatch.ts';

const OWNER_ACTOR = { type: 'user' as const, userId: '00000000-0000-4000-8000-000000000001', aal: 'aal1' as const };
const ORG_ID = '00000000-0000-4000-8000-000000000010';

const READY: SignVyOpsReadinessResult = {
  coworkerKey: 'gm',
  appEnabled: true,
  aiStopped: false,
  aiBudgetSpent: false,
  supportedPacks: [
    'renewal_and_expiry_pack',
    'post_seal_handoff_pack',
    'stuck_signers_and_installments_pack',
    'obligations_and_milestones_pack',
    'bulk_velocity_and_deposit_health_pack',
    'dossier_readiness_and_playbook_pack',
    'approvals_redlines_and_kyc_pack',
    'ca_webhooks_and_turnaround_health_pack',
    'vault_seal_and_scheduled_send_health_pack',
    'api_keys_templates_and_messaging_health_pack',
  ],
  actionHintVi: 'ready',
  actionHintEn: 'ready',
};

const BASE_RESULT: SignVyOpsDispatchResult = {
  kind: 'renewal_and_expiry_pack',
  asOf: '2026-10-31',
  pack: {
    kind: 'renewal_and_expiry_pack',
    horizonDays: 30,
    counts: {
      upcomingRenewalsCount: 0,
      overdueRenewalsCount: 0,
      noticeWindowDueCount: 1,
      noticeWindowBeyondHorizonCount: 1,
      expiringSoonSentCount: 0,
      expiringSoonHorizonCount: 0,
    },
    alerts: [{ alias: 'S1', kind: 'renewal_notice_due', dayBucket: 'd91_plus' }],
    truncated: false,
  },
  draftTasks: [],
  stagedTaskIds: [],
  summaryVi: 'summary vi',
  summaryEn: 'summary en',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: true,
  requiresHumanApproval: true,
  autoSent: 0,
  autoSigned: 0,
  tokensMinted: 0,
};

describe('runSignVyOpsDispatchRpc (#14017)', () => {
  it('keeps command input identical across AI-used -> AI-failed retries with the same idempotencyKey', async () => {
    const executedInputs: unknown[] = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input);
        return BASE_RESULT as unknown as T;
      },
    };
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };
    let attempt = 0;
    const reader = {
      planSignVyOpsDispatch: async (): Promise<SignVyOpsPlanResponse> => {
        attempt += 1;
        if (attempt === 1) {
          return {
            ai: 'used',
            plan: {
              kind: 'renewal_and_expiry_pack',
              windowDays: 30,
              horizonDays: 30,
              rationale: 'Tong hop gia han trong 30 ngay toi.',
            },
            fallback: false,
            tainted: true,
          };
        }
        return {
          ai: 'failed',
          plan: {
            kind: 'renewal_and_expiry_pack',
            windowDays: 30,
            horizonDays: 30,
            rationale: 'Fallback rationale.',
          },
          fallback: true,
          tainted: false,
        };
      },
    };

    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    const ai = signVyOpsAi(reader, budget);
    const key = 'sign-vy-p-replay-test-0001';

    const first = await runSignVyOpsDispatchRpc(
      ai,
      runtime,
      { taskText: 'Check contract renewals in 30 days', language: 'en', stageTasks: true, idempotencyKey: key },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      { meter },
    );
    const second = await runSignVyOpsDispatchRpc(
      ai,
      runtime,
      { taskText: 'Check contract renewals in 30 days', language: 'en', stageTasks: true, idempotencyKey: key },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      { meter },
    );

    expect(first.ai).toBe('used');
    expect(first.tainted).toBe(true);
    expect(second.ai).toBe('failed');
    expect(second.tainted).toBe(false);
    expect(executedInputs).toHaveLength(2);
    expect(executedInputs[1]).toEqual(executedInputs[0]);
  });

  it('does not consume DraftBudget for unmatched prompts', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    let plannerCalls = 0;
    const ai = signVyOpsAi(
      {
        planSignVyOpsDispatch: async () => {
          plannerCalls += 1;
          throw new Error('should not call model');
        },
      },
      budget,
    );
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(): Promise<T> => BASE_RESULT as unknown as T,
    };
    const meter: AiMeter = { admit: async () => {}, record: async () => {} };

    await expect(
      runSignVyOpsDispatchRpc(
        ai,
        runtime,
        { taskText: 'What is the weather today?', language: 'en' },
        { actor: OWNER_ACTOR, orgId: ORG_ID },
        { meter },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_VY_OPS_NO_MATCH', status: 422 });
    expect(plannerCalls).toBe(0);

    // Budget must still allow a real matching request right afterward.
    const res = await runSignVyOpsDispatchRpc(
      signVyOpsAi(
        {
          planSignVyOpsDispatch: async () => ({
            ai: 'used',
            plan: {
              kind: 'renewal_and_expiry_pack',
              windowDays: 30,
              horizonDays: 30,
              rationale: 'Prepare renewal counts.',
            },
            fallback: false,
            tainted: true,
          }),
        },
        budget,
      ),
      runtime,
      { taskText: 'Check contract renewals in 30 days', language: 'en' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      { meter },
    );
    expect(res.ai).toBe('used');
  });

  it('defaults direct dossier_readiness_and_playbook_pack RPC calls to windowDays 90 (#14247)', async () => {
    const executedInputs: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input as Record<string, unknown>);
        return BASE_RESULT as unknown as T;
      },
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    await runSignVyOpsDispatchRpc(
      signVyOpsAi(null, budget),
      runtime,
      { kind: 'dossier_readiness_and_playbook_pack', language: 'en' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      {},
    );
    expect(executedInputs[0]).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
    });
  });

  it('defaults direct approvals_redlines_and_kyc_pack RPC calls to windowDays 30 (#14275)', async () => {
    const executedInputs: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input as Record<string, unknown>);
        return BASE_RESULT as unknown as T;
      },
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    await runSignVyOpsDispatchRpc(
      signVyOpsAi(null, budget),
      runtime,
      { kind: 'approvals_redlines_and_kyc_pack', language: 'vi' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      {},
    );
    expect(executedInputs[0]).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
    });
  });

  it('defaults direct ca_webhooks_and_turnaround_health_pack RPC calls to windowDays 30 (#14301)', async () => {
    const executedInputs: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input as Record<string, unknown>);
        return BASE_RESULT as unknown as T;
      },
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    await runSignVyOpsDispatchRpc(
      signVyOpsAi(null, budget),
      runtime,
      { kind: 'ca_webhooks_and_turnaround_health_pack', language: 'vi' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      {},
    );
    expect(executedInputs[0]).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
    });
  });

  it('defaults direct vault_seal_and_scheduled_send_health_pack RPC calls to windowDays 30 and horizonDays 30 (#14337)', async () => {
    const executedInputs: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input as Record<string, unknown>);
        return BASE_RESULT as unknown as T;
      },
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    await runSignVyOpsDispatchRpc(
      signVyOpsAi(null, budget),
      runtime,
      { kind: 'vault_seal_and_scheduled_send_health_pack', language: 'vi' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      {},
    );
    expect(executedInputs[0]).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
  });

  it('defaults direct api_keys_templates_and_messaging_health_pack RPC calls to windowDays 30 and horizonDays 30 (#14434)', async () => {
    const executedInputs: Array<Record<string, unknown>> = [];
    const runtime = {
      query: async <T>(): Promise<T> => READY as unknown as T,
      execute: async <T>(_name: string, input: unknown): Promise<T> => {
        executedInputs.push(input as Record<string, unknown>);
        return BASE_RESULT as unknown as T;
      },
    };
    const budget = new DraftBudget({ perUserPerMinute: 5, perOrgPerMinute: 5 });
    await runSignVyOpsDispatchRpc(
      signVyOpsAi(null, budget),
      runtime,
      { kind: 'api_keys_templates_and_messaging_health_pack', language: 'vi' },
      { actor: OWNER_ACTOR, orgId: ORG_ID },
      {},
    );
    expect(executedInputs[0]).toMatchObject({
      kind: 'api_keys_templates_and_messaging_health_pack',
      windowDays: 30,
      horizonDays: 30,
    });
  });
});
