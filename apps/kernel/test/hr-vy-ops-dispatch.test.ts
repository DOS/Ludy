// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #14001 Vy -> HR dispatch follow-ups:
// - zHrVyOpsDispatchRpcInput accepts idempotencyKey without kind for free-text prompt dispatch
// - zHrVyOpsReadinessResult aligns coworkerKey to 'gm' (Vy)
// - runHrVyOpsDispatchRpc forwards idempotencyKey on free-text prompt dispatch
// - runHrVyOpsDispatchRpc refunds DraftBudget ticket on DomainError while releasing in finally
import { describe, expect, it, vi } from 'vitest';
import { metered, type AiMeter } from '@ludy/agent';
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
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => dispatchOk);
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

  it('keeps taintedAiInput stable as true across AI-used and fallback free-text retries', async () => {
    const query = vi.fn(async () => readinessOk);
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => dispatchOk);
    const budget = {
      take: vi.fn(() => ({ allowed: true as const, refund: vi.fn(), release: vi.fn() })),
    } as unknown as DraftBudget;
    const meter: AiMeter = {
      admit: vi.fn(async () => 'res-1'),
      record: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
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
        tainted: true,
      })),
    };
    const idempotencyKey = 'hr-vy-retry-stable';
    const promptInput = {
      taskText: 'kiểm tra đơn nghỉ phép và tăng ca đang chờ duyệt',
      stageTasks: true,
      language: 'vi' as const,
      idempotencyKey,
    };

    // Call 1: AI responds (tainted: true)
    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(reader, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      promptInput,
      { actor, orgId },
      { meter },
    );
    // Call 2: retry with same key while AI is unavailable (fallback)
    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      promptInput,
      { actor, orgId },
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]![1]).toEqual(execute.mock.calls[1]![1]);
    expect(execute.mock.calls[0]![1]).toMatchObject({
      taintedAiInput: true,
      idempotencyKey,
    });
  });

  it('refunds and releases the DraftBudget ticket when DomainError is thrown in isStopped before LLM runs', async () => {
    const refund = vi.fn();
    const release = vi.fn();
    const generatorSpy = vi.fn();
    const budget = {
      take: vi.fn(() => ({ allowed: true as const, refund, release })),
    } as unknown as DraftBudget;
    const reader = {
      planHrVyOpsDispatch: vi.fn(async () => {
        await metered('hr.vy_ops_dispatch', async () => {
          generatorSpy();
          return { usage: { inputTokens: 1, outputTokens: 1 } };
        });
        return {
          ai: 'used' as const,
          plan: {
            kind: 'attendance_approval_triage_pack' as const,
            month: null,
            horizonDays: 30,
            journeyFilter: 'all' as const,
            rationale: 'Matched attendance triage',
          },
          fallback: false,
          tainted: true,
        };
      }),
    };
    const meter: AiMeter = {
      admit: vi.fn(async () => 'res-1'),
      record: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    // Call 1: initial readiness ok. Call 2: guardAiMeter.isStopped() throws DomainError before admit().
    const query = vi
      .fn()
      .mockResolvedValueOnce(readinessOk)
      .mockRejectedValueOnce(new DomainError('FORBIDDEN', 403, 'Role changed mid-flight'));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => dispatchOk);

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

    expect(generatorSpy).not.toHaveBeenCalled();
    expect(meter.admit).not.toHaveBeenCalled();
    // Both guardAiMeter.onAdmitRejected and the RPC catch block call refund() (idempotent on real DraftBudget).
    expect(refund).toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not refund DraftBudget ticket when DomainError is thrown in post-LLM readiness check', async () => {
    const refund = vi.fn();
    const release = vi.fn();
    const generatorSpy = vi.fn();
    const budget = {
      take: vi.fn(() => ({ allowed: true as const, refund, release })),
    } as unknown as DraftBudget;
    const reader = {
      planHrVyOpsDispatch: vi.fn(async () => {
        await metered('hr.vy_ops_dispatch', async () => {
          generatorSpy();
          return { usage: { inputTokens: 1, outputTokens: 1 } };
        });
        return {
          ai: 'used' as const,
          plan: {
            kind: 'attendance_approval_triage_pack' as const,
            month: null,
            horizonDays: 30,
            journeyFilter: 'all' as const,
            rationale: 'Matched attendance triage',
          },
          fallback: false,
          tainted: true,
        };
      }),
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
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => dispatchOk);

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

    expect(generatorSpy).toHaveBeenCalledTimes(1);
    expect(refund).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it('forwards bhxh_gl_reconcile_pack month and idempotencyKey from free-text dispatch', async () => {
    const bhxhResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'bhxh_gl_reconcile_pack',
      pack: {
        kind: 'bhxh_gl_reconcile_pack',
        month: '2026-11',
        quarter: '2026-Q4',
        regime: 'tt133',
        mapStatus: 'commentary',
        glAvailable: false,
        frozenRunCount: 0,
        totals: {
          expectedAccrued: '0',
          glPeriodCredit: '0',
          glPeriodDebit: '0',
          accrualDelta: '0',
          unpaidRemaining: '0',
          expectedExpenseDebit: '0',
          glExpenseDebit: '0',
          expenseDelta: '0',
        },
        proposals: {
          pendingPostingCount: 0,
          approvedPostingCount: 0,
          pendingPaymentCount: 0,
          approvedPaymentCount: 0,
        },
        accounts: [],
        pitTieOut: {
          quarter: '2026-Q4',
          monthExpectedPit: '0',
          monthGl3335Credit: '0',
          monthDelta: '0',
          quarterExpectedPit: '0',
          quarterGl3335Credit: '0',
          quarterDelta: '0',
          status: 'not_due',
        },
        funds: [],
        c12: {
          imported: false,
          status: null,
          c12Total: '0',
          payrollBhxhTotal: '0',
          diffTotal: '0',
          missingCount: 0,
          extraCount: 0,
          diffCount: 0,
        },
        movements: { d02Increase: 0, d02Adjust: 0, d02Decrease: 0, d02Total: 0 },
        tk1ts: { activeEmployeeCount: 0, withInsuranceCount: 0, missingInsuranceCount: 0, erasedCount: 0 },
      },
      summaryVi: 'Đối chiếu sổ cái & BHXH 2026-11',
      summaryEn: 'GL & BHXH reconcile 2026-11',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'bhxh_gl_reconcile_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => bhxhResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-bhxh-2026-11';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'đối chiếu BHXH C12 và sổ cái 334/338x/3335 tháng 2026-11',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('bhxh_gl_reconcile_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'bhxh_gl_reconcile_pack',
        month: '2026-11',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards payroll_variance_review_pack month and idempotencyKey from free-text dispatch', async () => {
    const emptyMetric = { current: null, baseline: null, deltaAmount: null, deltaPercent: null };
    const varianceResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'payroll_variance_review_pack',
      pack: {
        kind: 'payroll_variance_review_pack',
        month: '2026-11',
        hasRun: true,
        runStatus: 'draft',
        hasBaseline: true,
        baselineMonth: '2026-10',
        baselineStatus: 'approved',
        totalsSuppressed: false,
        totals: {
          gross: { current: '30000000', baseline: '25000000', deltaAmount: '5000000', deltaPercent: '20.0' },
          net: { current: '26000000', baseline: '22000000', deltaAmount: '4000000', deltaPercent: '18.2' },
          employerCost: { current: '36000000', baseline: '30000000', deltaAmount: '6000000', deltaPercent: '20.0' },
          employeeInsurance: emptyMetric,
          pit: emptyMetric,
        },
        headcount: { current: 2, baseline: 2, joiners: 0, leavers: 0, unchanged: 1, flaggedCount: 1 },
        departments: [
          {
            alias: 'D1',
            isUnassigned: false,
            headcountCurrent: 2,
            headcountBaseline: 2,
            suppressed: false,
            deltaNet: '4000000',
            deltaPercent: '18.2',
          },
        ],
        suppressedDepartmentCount: 0,
        reasonCounts: [{ reason: 'bonus_or_retro', count: 1 }],
        movers: [{ alias: 'E1', departmentAlias: 'D1', deltaPercent: '35.0', reasons: ['bonus_or_retro'] }],
        suppressedMoverCount: 0,
        totalMoverCount: 1,
        truncated: false,
      },
      summaryVi: 'Biến động lương 2026-11',
      summaryEn: 'Payroll variance 2026-11',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'payroll_variance_review_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => varianceResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-var-2026-11';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'rà soát biến động lương tháng 2026-11',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('payroll_variance_review_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'payroll_variance_review_pack',
        month: '2026-11',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards timesheet_signoff_and_exceptions_pack month and idempotencyKey from free-text dispatch', async () => {
    const timesheetResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'timesheet_signoff_and_exceptions_pack',
      pack: {
        kind: 'timesheet_signoff_and_exceptions_pack',
        month: '2026-11',
        hasPeriod: true,
        periodStatus: 'published',
        payrollRunStatus: 'draft',
        isGlobalPack: false,
        canLockTimesheet: false,
        signoff: { total: 3, pending: 1, confirmed: 1, disputed: 1, resolved: 0 },
        exceptions: {
          totalBlockers: 4,
          missingCheckoutCount: 1,
          geofenceKioskAnomalyCount: 0,
          pendingCorrectionCount: 0,
          pendingOvertimeCount: 1,
          timesheetDisputeCount: 1,
          retainedLockBlockerCount: 0,
          lateCount: 2,
          earlyLeaveCount: 1,
          snapshotMissingCheckoutCount: 1,
          otCapRiskCount: 1,
          otCapNearRiskCount: 0,
        },
        anomalyKinds: [],
        art107Warnings: [{ code: 'monthly_ot_exceeded', count: 1 }],
        departments: [
          {
            alias: 'D1',
            isUnassigned: false,
            headcount: 2,
            suppressed: false,
            pendingCount: 1,
            confirmedCount: 1,
            disputedCount: 0,
            resolvedCount: 0,
            missingCheckoutCount: 1,
            lateCount: 2,
            earlyLeaveCount: 1,
            geofenceKioskAnomalyCount: 0,
            pendingCorrectionCount: 0,
            pendingOvertimeCount: 1,
            art107WarningCount: 1,
          },
        ],
        suppressedDepartmentCount: 1,
        truncated: false,
      },
      summaryVi: 'Bảng công & ngoại lệ 2026-11',
      summaryEn: 'Timesheet & exceptions 2026-11',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'timesheet_signoff_and_exceptions_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => timesheetResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-ts-2026-11';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'rà soát xác nhận bảng công tháng 2026-11',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('timesheet_signoff_and_exceptions_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'timesheet_signoff_and_exceptions_pack',
        month: '2026-11',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards pit_annual_reconcile_pack tax year month and idempotencyKey from free-text dispatch', async () => {
    const pitAnnualResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'pit_annual_reconcile_pack',
      pack: {
        kind: 'pit_annual_reconcile_pack',
        taxYear: 2025,
        glAvailable: false,
        status: 'unposted',
        totalsSuppressed: true,
        employeePitSuppressed: true,
        contractorPitSuppressed: false,
        totals: {
          employeePitTotal: null,
          contractorPitTotal: null,
          expectedTotalPit: null,
          gl3335OpeningCredit: null,
          gl3335OpeningDebit: null,
          gl3335AnnualCredit: null,
          gl3335AnnualDebit: null,
          gl3335ClosingCredit: null,
          gl3335ClosingDebit: null,
          annualDelta: null,
          unpaidRemaining: null,
        },
        discrepancies: {
          mismatchMonths: 0,
          unpostedMonths: 1,
          partialPaymentMonths: 0,
          matchedMonths: 0,
          notDueMonths: 11,
          frozenRunCount: 1,
        },
        suppressedMonthCount: 1,
        checklist: {
          total: 1,
          eligible: 0,
          authorized: 0,
          pendingAuth: 1,
          declined: 0,
          missing03Tncn: 0,
          erasedCount: 0,
        },
        months: [],
      },
      summaryVi: 'Quyết toán TNCN 2025 (05/QTT-TNCN, unposted)',
      summaryEn: 'Annual PIT reconcile 2025 (05/QTT-TNCN, unposted)',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'pit_annual_reconcile_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => pitAnnualResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-pit-2025';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'đối chiếu quyết toán 05/QTT-TNCN năm 2025',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('pit_annual_reconcile_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'pit_annual_reconcile_pack',
        month: '2025-12',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards payroll_budget_and_dept_cost_pack month and idempotencyKey from free-text dispatch', async () => {
    const budgetCostResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'payroll_budget_and_dept_cost_pack',
      pack: {
        kind: 'payroll_budget_and_dept_cost_pack',
        month: '2026-10',
        currency: 'VND',
        budgetAvailable: true,
        budgetTotalsSuppressed: false,
        committedOffersSuppressed: false,
        budgetOrg: {
          hasBudget: true,
          status: 'within_budget',
          actualSource: 'locked_run',
          activeHeadcount: 4,
          committedOfferCount: 0,
          approvedHeadcount: 4,
          budgetCap: '200000000',
          actualPayroll: '120000000',
          committedOffers: '0',
          plannedHires: '0',
          actualPlusCommitted: '120000000',
          totalForecast: '120000000',
          varianceVsActual: '80000000',
          varianceVsCommitted: '80000000',
          varianceVsForecast: '80000000',
          utilizationActualPct: '60.00',
          utilizationCommittedPct: '60.00',
          utilizationForecastPct: '60.00',
        },
        cashCliffsSuppressed: false,
        cashCliffCount60d: 0,
        cashCliffReasons: [],
        overBudgetScopeCount: 0,
        nearCapScopeCount: 0,
        budgetDepartments: [],
        budgetBranches: [],
        suppressedBudgetDepartmentCount: 0,
        suppressedBudgetBranchCount: 0,
        deptCost: {
          payrollRunCount: 1,
          hasLockedRun: true,
          totalsSuppressed: false,
          tripExpensesSuppressed: false,
          totalEmployeeCount: 4,
          grossPay: '100000000',
          employerInsurance: '18000000',
          employerUnionFee: '2000000',
          employerCost: '120000000',
          approvedTripExpenses: '0',
          totalPersonnelCost: '120000000',
          departments: [],
          suppressedDepartmentCount: 0,
          accountAllocations: [],
          suppressedAllocationCount: 0,
        },
        truncated: false,
      },
      summaryVi: 'Ngân sách & chi phí phòng ban 2026-10 (within_budget)',
      summaryEn: 'Budget & dept cost 2026-10 (within_budget)',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'payroll_budget_and_dept_cost_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => budgetCostResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-budget-2026-10';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Kiểm tra ngân sách quỹ lương tháng 2026-10',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('payroll_budget_and_dept_cost_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'payroll_budget_and_dept_cost_pack',
        month: '2026-10',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards contractors_and_recruiting_pipeline_pack free-text dispatch with month and idempotency (#14300)', async () => {
    const crResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'contractors_and_recruiting_pipeline_pack',
      pack: {
        kind: 'contractors_and_recruiting_pipeline_pack',
        month: '2026-10',
        taxYear: 2026,
        currency: 'VND',
        isGlobalPack: false,
        contractors: {
          activeContractorsCount: 3,
          residentActiveCount: 3,
          nonResidentActiveCount: 0,
          missingTaxCodeCount: 0,
          activeCommitment08Count: 2,
          missingCommitment08Count: 1,
          missingCommitment08WithUnpaidCount: 1,
          splitPaymentWarningPayoutCount: 0,
          erasedContractorsExcludedCount: 0,
          otherCurrencyUnpaidPayoutCount: 0,
          qtt052: {
            taxYear: 2026,
            available: true,
            contractorCount: 2,
            residentCount: 2,
            nonResidentCount: 0,
            withCommitment08Count: 1,
            approvedOrPaidPayoutCount: 2,
          },
          payouts: {
            pending: {
              payoutCount: 2,
              contractorCount: 2,
              suppressed: false,
              grossAmount: '20000000',
              pitAmount: '2000000',
              netAmount: '18000000',
            },
            approvedUnpaid: {
              payoutCount: 0,
              contractorCount: 0,
              suppressed: false,
              grossAmount: '0',
              pitAmount: '0',
              netAmount: '0',
            },
            totalUnpaid: {
              payoutCount: 2,
              contractorCount: 2,
              suppressed: false,
              grossAmount: '20000000',
              pitAmount: '2000000',
              netAmount: '18000000',
            },
          },
        },
        recruiting: {
          openRolesCount: 2,
          activeCandidatesCount: 5,
          stages: {
            applied: 1,
            screening: 2,
            interview: 1,
            offer: 1,
            hired: 0,
            rejected: 0,
          },
          slaOverdueStagesCount: 1,
          slaOverdueScreeningCount: 1,
          slaOverdueInterviewCount: 0,
          overdueScorecardsCount: 1,
          expiringOffersCount: 1,
          acceptedNotHiredOffersCount: 0,
          missingOnboardingCount: 0,
          bottleneckCandidatesCount: 2,
          erasedExcludedCount: 0,
          timeToHire: {
            sampleSize: 0,
            suppressed: false,
            avgDays: null,
            medianDays: null,
          },
        },
        truncated: false,
      },
      summaryVi: 'CTV & tuyển dụng 2026-10',
      summaryEn: 'Contractors & recruiting 2026-10',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [
        ...readinessOk.supportedPacks,
        'contractors_and_recruiting_pipeline_pack' as const,
      ],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => crResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-ctv-rec-2026-10';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Kiểm tra CTV thiếu cam kết 08/CK-TNCN tháng 2026-10',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('contractors_and_recruiting_pipeline_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'contractors_and_recruiting_pipeline_pack',
        month: '2026-10',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('routes natural-language offboarding, expenses, and commission prompt to Pack #11 with taintedAiInput (#14336)', async () => {
    const oecResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'offboarding_expenses_and_commission_pack',
      pack: {
        kind: 'offboarding_expenses_and_commission_pack',
        month: '2026-10',
        currency: 'VND',
        isGlobalPack: false,
        offboarding: {
          employeeCount: 2,
          readyCount: 1,
          blockedCount: 1,
          erasedExcludedCount: 0,
          settlementSuppressed: false,
          estimatedFinalPayNet: '30000000',
          unreturnedAssetsCount: 1,
          pendingTasksCount: 0,
          pendingExitJourneyItemsCount: 0,
          pendingLeaveRequestsCount: 0,
          pendingAttendanceCorrectionsCount: 0,
          unconfirmedTimesheetsCount: 0,
          openSalaryAdvancesCount: 0,
          unsyncedSettlementCount: 0,
          cert03IssuedCount: 0,
          cert03EligibleCount: 2,
          cert03MissingTaxCodeCount: 0,
          d02ReadyCount: 2,
          d02NeedsInsuranceNoCount: 0,
          d02ReportedCount: 0,
        },
        staffExpenses: {
          erasedExcludedCount: 0,
          missingVatAboveThresholdCount: 1,
          softCapsSuppressed: false,
          softCapAlertCount: 1,
          softCapExceededCount: 0,
          duplicateFlaggedCount: 2,
          invoiceTupleDuplicateCount: 1,
          receiptShaDuplicateCount: 1,
          vendorTupleDuplicateCount: 0,
          buckets: {
            draft: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            submitted: { claimCount: 2, employeeCount: 2, suppressed: false, amount: '1200000' },
            approvedUnsettled: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            approvedSettled: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            totalActive: { claimCount: 2, employeeCount: 2, suppressed: false, amount: '1200000' },
          },
        },
        salesCommissions: {
          erasedExcludedCount: 0,
          rejectedCount: 0,
          cancelledCount: 0,
          clawbackDraftCount: 1,
          clawbackApprovedCount: 0,
          buckets: {
            draftCommission: { lineCount: 2, employeeCount: 2, suppressed: false, amount: '4000000' },
            draftClawback: { lineCount: 1, employeeCount: 1, suppressed: true, amount: null },
            approvedSynced: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            approvedUnsynced: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            totalApproved: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
          },
        },
        truncated: false,
      },
      summaryVi: 'Nghỉ việc, hoàn ứng & hoa hồng 2026-10',
      summaryEn: 'Offboarding, expenses & commission 2026-10',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [
        ...readinessOk.supportedPacks,
        'offboarding_expenses_and_commission_pack' as const,
      ],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => oecResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-oec-2026-10';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Rà soát hoàn ứng chi phí và cảnh báo trùng hóa đơn tháng 2026-10',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('offboarding_expenses_and_commission_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'offboarding_expenses_and_commission_pack',
        month: '2026-10',
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('forwards extracted non-adjacent baselineMonth for payroll_variance_review_pack and guards explicit month override (#14179)', async () => {
    const emptyMetric = { current: null, baseline: null, deltaAmount: null, deltaPercent: null };
    const varianceResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'payroll_variance_review_pack',
      pack: {
        kind: 'payroll_variance_review_pack',
        month: '2026-03',
        hasRun: true,
        runStatus: 'draft',
        hasBaseline: true,
        baselineMonth: '2026-01',
        baselineStatus: 'approved',
        totalsSuppressed: false,
        totals: {
          gross: { current: '30000000', baseline: '20000000', deltaAmount: '10000000', deltaPercent: '50.0' },
          net: { current: '26000000', baseline: '18000000', deltaAmount: '8000000', deltaPercent: '44.4' },
          employerCost: { current: '36000000', baseline: '24000000', deltaAmount: '12000000', deltaPercent: '50.0' },
          employeeInsurance: emptyMetric,
          pit: emptyMetric,
        },
        headcount: { current: 2, baseline: 2, joiners: 0, leavers: 0, unchanged: 0, flaggedCount: 2 },
        departments: [],
        suppressedDepartmentCount: 0,
        reasonCounts: [],
        movers: [],
        suppressedMoverCount: 0,
        totalMoverCount: 0,
        truncated: false,
      },
      summaryVi: 'Biến động lương 2026-03 so với 2026-01',
      summaryEn: 'Payroll variance 2026-03 vs 2026-01',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [...readinessOk.supportedPacks, 'payroll_variance_review_pack' as const],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => varianceResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;

    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Payroll variance March 2026 vs January 2026',
        language: 'en',
        idempotencyKey: 'hr-vy-var-nonadj',
      },
      { actor, orgId },
    );

    expect(execute).toHaveBeenLastCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'payroll_variance_review_pack',
        month: '2026-03',
        baselineMonth: '2026-01',
        taintedAiInput: true,
      }),
      expect.objectContaining({ orgId, idempotencyKey: 'hr-vy-var-nonadj' }),
    );

    // Explicit month override that differs from planned target must NOT carry stale plan baselineMonth or rationale.
    const overrideRes = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Payroll variance March 2026 vs January 2026',
        month: '2026-02',
        language: 'en',
        idempotencyKey: 'hr-vy-var-override',
      },
      { actor, orgId },
    );
    const overridePayload = execute.mock.calls[1]![1];
    expect(overridePayload.month).toBe('2026-02');
    expect(overridePayload.baselineMonth).toBeUndefined();
    expect(overrideRes.rationale).toBeNull();

    // Comparison-only prompt with explicit input.month forwards the recognized baselineMonth.
    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Payroll variance vs January 2026',
        month: '2026-06',
        language: 'en',
        idempotencyKey: 'hr-vy-var-compare-only',
      },
      { actor, orgId },
    );
    expect(execute).toHaveBeenLastCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'payroll_variance_review_pack',
        month: '2026-06',
        baselineMonth: '2026-01',
      }),
      expect.objectContaining({ orgId, idempotencyKey: 'hr-vy-var-compare-only' }),
    );

    // Non-month packs (month: null) preserve valid rationale even when caller supplies input.month.
    const triageReader = {
      planHrVyOpsDispatch: vi.fn(async () => ({
        ai: 'used' as const,
        plan: {
          kind: 'attendance_approval_triage_pack' as const,
          month: null,
          horizonDays: 30,
          journeyFilter: 'all' as const,
          rationale: 'Valid triage rationale',
        },
        fallback: false,
        tainted: true,
      })),
    };
    const triageBudget = {
      take: vi.fn(() => ({ allowed: true as const, refund: vi.fn(), release: vi.fn() })),
    } as unknown as DraftBudget;
    const triageMeter: AiMeter = {
      admit: vi.fn(async () => 'res-triage'),
      record: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const triageRes = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(triageReader, triageBudget),
      {
        query: vi.fn(async () => readinessOk),
        execute: vi.fn(async () => dispatchOk),
      } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'kiểm tra đơn nghỉ phép đang chờ duyệt',
        month: '2026-06',
        language: 'vi',
        idempotencyKey: 'hr-vy-triage-month-rationale',
      },
      { actor, orgId },
      { meter: triageMeter },
    );
    expect(triageRes.rationale).toBe('Valid triage rationale');
  });

  it('routes natural-language certificates and discipline prompt to Pack #12 with horizonDays and taintedAiInput (#14414)', async () => {
    const certDiscResult: HrVyOpsDispatchResult = {
      ...dispatchOk,
      kind: 'certificates_and_discipline_compliance_pack',
      pack: {
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 60,
        isGlobalPack: false,
        certificates: {
          activeEmployeeCount: 4,
          erasedExcludedCount: 1,
          validSuppressed: false,
          validCount: 5,
          expired: { suppressed: true, recordCount: null, employeeCount: null },
          expiredMandatory: { suppressed: true, recordCount: null, employeeCount: null },
          expiringWithinHorizon: { suppressed: false, recordCount: 2, employeeCount: 2 },
          expiring30d: { suppressed: false, recordCount: 0, employeeCount: 0 },
          expiring60d: { suppressed: false, recordCount: 2, employeeCount: 2 },
          missingEvidence: { suppressed: false, recordCount: 3, employeeCount: 2 },
          missingEvidenceMandatory: { suppressed: false, recordCount: 2, employeeCount: 2 },
          employeesWithoutValidCert: { suppressed: false, recordCount: 0, employeeCount: 0 },
          categories: [],
          suppressedCategoryCount: 2,
        },
        discipline: {
          erasedExcludedCount: 1,
          suppressed: true,
          active: { suppressed: true, recordCount: null, employeeCount: null },
          expungementDueNow: { suppressed: true, recordCount: null, employeeCount: null },
          expungementUpcoming: { suppressed: true, recordCount: null, employeeCount: null },
          missingHearingMetadata: { suppressed: true, recordCount: null, employeeCount: null },
          expunged: { suppressed: false, recordCount: 0, employeeCount: 0 },
          byForm: [],
          suppressedFormCount: 1,
        },
        truncated: false,
      },
      summaryVi: 'Chứng chỉ & kỷ luật (60 ngày)',
      summaryEn: 'Certificates & discipline (60d)',
    };
    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [
        ...readinessOk.supportedPacks,
        'certificates_and_discipline_compliance_pack' as const,
      ],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => certDiscResult);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const idempotencyKey = 'hr-vy-cert-60d';

    const res = await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 60 ngày và xóa án tích Điều 126',
        stageTasks: true,
        language: 'vi',
        idempotencyKey,
      },
      { actor, orgId },
    );

    expect(res.kind).toBe('certificates_and_discipline_compliance_pack');
    expect(execute).toHaveBeenCalledWith(
      HR_VY_OPS_DISPATCH_COMMAND,
      expect.objectContaining({
        kind: 'certificates_and_discipline_compliance_pack',
        horizonDays: 60,
        stageTasks: true,
        taintedAiInput: true,
        idempotencyKey,
      }),
      expect.objectContaining({
        orgId,
        idempotencyKey,
      }),
    );
  });

  it('enforces fixed 30/60/90 horizonDays buckets for Pack #12 while snapping free-text and keeping Pack #2 flexible (#14443)', async () => {
    for (const validBucket of [30, 60, 90] as const) {
      expect(
        zHrVyOpsDispatchRpcInput.parse({
          kind: 'certificates_and_discipline_compliance_pack',
          horizonDays: validBucket,
        }).horizonDays,
      ).toBe(validBucket);
    }
    for (const invalidBucket of [15, 31, 32, 45, 89]) {
      expect(() =>
        zHrVyOpsDispatchRpcInput.parse({
          kind: 'certificates_and_discipline_compliance_pack',
          horizonDays: invalidBucket,
        }),
      ).toThrow();
    }
    // Pack #2 still accepts arbitrary 1..90 values.
    expect(
      zHrVyOpsDispatchRpcInput.parse({
        kind: 'probation_contract_renewal_pack',
        horizonDays: 45,
      }).horizonDays,
    ).toBe(45);

    const query = vi.fn(async () => ({
      ...readinessOk,
      supportedPacks: [
        ...readinessOk.supportedPacks,
        'certificates_and_discipline_compliance_pack' as const,
      ],
    }));
    const execute = vi.fn<
      (cmd: string, payload: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<HrVyOpsDispatchResult>
    >(async () => dispatchOk);
    const budget = { take: vi.fn() } as unknown as DraftBudget;
    const planHrVyOpsDispatchMock = vi.fn();

    // Explicit non-bucket horizonDays passed alongside free-text routing to Pack #12 is rejected (400)
    // before spending DraftBudget or calling the AI planner.
    await expect(
      runHrVyOpsDispatchRpc(
        hrVyOpsAi({ planHrVyOpsDispatch: planHrVyOpsDispatchMock }, budget),
        { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
        {
          taskText: 'Kiểm tra chứng chỉ sắp hết hạn',
          horizonDays: 31,
          language: 'vi',
        },
        { actor, orgId },
      ),
    ).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect(execute).not.toHaveBeenCalled();
    expect(budget.take).not.toHaveBeenCalled();
    expect(planHrVyOpsDispatchMock).not.toHaveBeenCalled();

    // Free-text adjacent horizons (31 vs 32) without explicit horizonDays both snap to bucket 60.
    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 31 ngày',
        language: 'vi',
      },
      { actor, orgId },
    );
    await runHrVyOpsDispatchRpc(
      hrVyOpsAi(null, budget),
      { query, execute } as unknown as Pick<Runtime, 'query' | 'execute'>,
      {
        taskText: 'Kiểm tra chứng chỉ sắp hết hạn trong 32 ngày',
        language: 'vi',
      },
      { actor, orgId },
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0]![1].horizonDays).toBe(60);
    expect(execute.mock.calls[1]![1].horizonDays).toBe(60);
  });
});
