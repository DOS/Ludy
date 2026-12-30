// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #14001 Vy -> HR dispatch follow-ups:
// - zHrVyOpsDispatchRpcInput accepts idempotencyKey without kind for free-text prompt dispatch
// - zHrVyOpsReadinessResult aligns coworkerKey to 'gm' (Vy)
// - runHrVyOpsDispatchRpc forwards idempotencyKey on free-text prompt dispatch
// - runHrVyOpsDispatchRpc refunds DraftBudget ticket on DomainError while releasing in finally
import { describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import {
  HR_VY_OPS_DISPATCH_COMMAND,
  HR_VY_OPS_READINESS_QUERY,
  zHrVyOpsDispatchRpcInput,
  zHrVyOpsReadinessResult,
  type HrVyOpsDispatchResult,
  type HrVyOpsReadinessResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from '../src/ai-draft-limit.ts';
import { hrVyOpsAi, runHrVyOpsDispatchRpc } from '../src/hr-vy-ops-dispatch.ts';

const orgId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const actor: UserActor = { type: 'user', userId, aal: 'aal1' };

const readinessOk: HrVyOpsReadinessResult = {
  coworkerKey: 'gm',
  appEnabled: true,
  aiStopped: false,
  aiBudgetSpent: false,
  supportedPacks: ['payroll_close_readiness_pack', 'attendance_approval_triage_pack'],
  actionHintVi: 'Sẵn sàng',
  actionHintEn: 'Ready',
};

const dispatchOk: HrVyOpsDispatchResult = {
  kind: 'attendance_approval_triage_pack',
  asOf: '2026-12-30',
  legalEntityId: null,
  pack: {
    kind: 'attendance_approval_triage_pack',
    totalPending: 0,
    counts: {
      leave: 0,
      overtime: 0,
      attendanceCorrection: 0,
      shiftSwap: 0,
      businessTrip: 0,
      profileChange: 0,
      employmentLetter: 0,
    },
  },
  draftTasks: [],
  stagedTaskIds: [],
  summaryVi: 'Tổng 0 đơn chờ duyệt.',
  summaryEn: '0 pending approvals.',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: false,
  requiresHumanApproval: true,
  autoApproved: 0,
  autoTerminated: 0,
  outboundSendsCreated: 0,
};

describe('hr-vy-ops-dispatch follow-ups (#14001)', () => {
  it('accepts idempotencyKey on free-text dispatch and aligns readiness coworkerKey to gm', () => {
    const parsedPrompt = zHrVyOpsDispatchRpcInput.parse({
      taskText: 'rà soát đơn chấm công chờ duyệt',
      stageTasks: true,
      language: 'vi',
      idempotencyKey: 'hr-vy-prompt-retry-0001',
    });
    expect(parsedPrompt.kind).toBeUndefined();
    expect(parsedPrompt.idempotencyKey).toBe('hr-vy-prompt-retry-0001');

    expect(zHrVyOpsReadinessResult.parse(readinessOk).coworkerKey).toBe('gm');
    expect(() =>
      zHrVyOpsReadinessResult.parse({ ...readinessOk, coworkerKey: 'finance' }),
    ).toThrow();
  });

  it('forwards idempotencyKey to runtime.execute on free-text prompt dispatch', async () => {
    const query = vi.fn(async () => readinessOk);
    const execute = vi.fn(async () => dispatchOk);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-test-retry';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'kiểm tra đơn nghỉ phép và tăng ca đang chờ duyệt',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('attendance_approval_triage_pack');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        stageTasks: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
    expect(query).toHaveBeenCalledWith(HR_VY_OPS_READINESS_QUERY, {}, { actor, orgId });
  });

  it('refunds and releases the DraftBudget ticket when DomainError is thrown before planning completes', async () => {
    const refund = vi.fn();
    const release = vi.fn();
    const budget = {
      take: vi.fn(() => ({ allowed: true as const, refund, release })),
    } as unknown as DraftBudget;
    const reader = {
      planHrVyOpsDispatch: vi.fn(async () => {
        throw new Error('should not call LLM when pre-check throws DomainError');
      }),
    };
    const meter: AiMeter = {
      admit: vi.fn(async () => 'res-1'),
      record: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const query = vi
      .fn()
      .mockResolvedValueOnce(readinessOk)
      .mockRejectedValueOnce(new DomainError('FORBIDDEN', 403, 'Role changed mid-flight'));
    const execute = vi.fn(async () => dispatchOk);

    await expect(
      runHrVyOpsDispatchRpc(
        hrVyOpsAi(reader, budget),
        { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
        {
          taskText: 'kiểm tra đơn chấm công chờ duyệt',
          stageTasks: false,
          language: 'vi',
        },
        { actor, orgId },
        { meter },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(reader.planHrVyOpsDispatch).not.toHaveBeenCalled();
    expect(refund).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not refund DraftBudget ticket when DomainError is thrown after planning completes', async () => {
    const refund = vi.fn();
    const release = vi.fn();
    const budget = {
      take: vi.fn(() => ({ allowed: true as const, refund, release })),
    } as unknown as DraftBudget;
    const reader = {
      planHrVyOpsDispatch: vi.fn(async () => ({
        ai: 'used' as const,
        plan: {
          kind: 'attendance_approval_triage_pack' as const,
          month: null,
          horizonDays: 30,
          journeyFilter: 'all' as const,
          rationale: 'Matched attendance triage',
        },
        fallback: false,
        tainted: false,
      })),
    };
    const meter: AiMeter = {
      admit: vi.fn(async () => 'res-1'),
      record: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    // Initial readiness ok, isStopped pre-admit ok, isStopped post-admit ok, post-LLM readiness throws DomainError.
    const query = vi
      .fn()
      .mockResolvedValueOnce(readinessOk)
      .mockResolvedValueOnce(readinessOk)
      .mockResolvedValueOnce(readinessOk)
      .mockRejectedValueOnce(new DomainError('FORBIDDEN', 403, 'Role revoked after call'));
    const execute = vi.fn(async () => dispatchOk);

    await expect(
      runHrVyOpsDispatchRpc(
        hrVyOpsAi(reader, budget),
        { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
        {
          taskText: 'kiểm tra đơn chấm công chờ duyệt',
          stageTasks: false,
          language: 'vi',
        },
        { actor, orgId },
        { meter },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    expect(reader.planHrVyOpsDispatch).toHaveBeenCalledTimes(1);
    expect(refund).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });
});
