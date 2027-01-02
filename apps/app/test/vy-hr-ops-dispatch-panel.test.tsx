// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for VyHrOpsDispatchPanel free-text idempotency (#14001):
// - Free-text prompt dispatch with stageTasks: true sends a valid idempotencyKey
// - Retrying after a network error reuses the exact same idempotencyKey
// - Changing the prompt text rotates to a fresh idempotencyKey
// - Completing successfully clears the pending key so a subsequent run gets a fresh key
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  zHrVyOpsDispatchKey,
  type HrVyOpsCertificatesDisciplinePack,
  type HrVyOpsContractorsRecruitingPack,
  type HrVyOpsDispatchResult,
  type HrVyOpsOffboardingExpensesCommissionPack,
  type HrVyOpsPayrollBudgetDeptCostPack,
  type HrVyOpsPayrollVarianceReviewPack,
  type HrVyOpsPitAnnualReconcilePack,
  type HrVyOpsTimesheetSignoffExceptionsPack,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  dispatchCalls: [] as Array<Record<string, unknown>>,
  dispatchHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      [key: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'hr' && path[1] === 'vyOps' && path[2] === 'readiness') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    coworkerKey: 'gm',
                    appEnabled: true,
                    aiStopped: false,
                    aiBudgetSpent: false,
                    supportedPacks: [
                      'payroll_close_readiness_pack',
                      'probation_contract_renewal_pack',
                      'onboarding_offboarding_gaps_pack',
                      'attendance_approval_triage_pack',
                      'bhxh_gl_reconcile_pack',
                      'payroll_variance_review_pack',
                      'timesheet_signoff_and_exceptions_pack',
                      'pit_annual_reconcile_pack',
                      'payroll_budget_and_dept_cost_pack',
                      'contractors_and_recruiting_pipeline_pack',
                      'offboarding_expenses_and_commission_pack',
                      'certificates_and_discipline_compliance_pack',
                    ],
                    actionHintVi: 'Sẵn sàng',
                    actionHintEn: 'Ready',
                  }),
              };
            }
            return { queryKey: path, queryFn: () => Promise.resolve({}) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown) => void }) => ({
            mutationFn: async (vars: Record<string, unknown>) => {
              mockState.dispatchCalls.push(vars);
              return await mockState.dispatchHandler(vars);
            },
            onSuccess: opts?.onSuccess,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyHrOpsDispatchPanel } = await import('../src/components/vy/vy-hr-ops-dispatch-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

const okResult: HrVyOpsDispatchResult = {
  kind: 'attendance_approval_triage_pack',
  asOf: '2026-12-30',
  legalEntityId: null,
  pack: {
    kind: 'attendance_approval_triage_pack',
    totalPending: 1,
    counts: {
      leave: 1,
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
  summaryVi: 'Tổng 1 đơn chờ duyệt.',
  summaryEn: '1 pending approval.',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: false,
  requiresHumanApproval: true,
  autoApproved: 0,
  autoTerminated: 0,
  outboundSendsCreated: 0,
};

describe('VyHrOpsDispatchPanel idempotency (#14001)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    mockState.qc.clear();
    mockState.dispatchCalls = [];
    mockState.dispatchHandler.mockReset();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  it('reuses the same idempotencyKey when retrying a failed free-text stageTasks prompt and rotates after edit or success', async () => {
    mockState.dispatchHandler
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce(okResult)
      .mockRejectedValueOnce(new Error('Transient failure'))
      .mockResolvedValue(okResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const input = container.querySelector('[data-testid="vy-hr-ops-task-input"]')!;
    const checkbox = container.querySelector('[data-testid="vy-hr-ops-stage-tasks"]')!;
    const form = container.querySelector('form')!;

    await act(async () => {
      typeInput(input, 'rà soát đơn nghỉ phép chờ duyệt');
      clickNode(checkbox);
    });

    // First attempt fails (simulated network drop).
    await act(async () => {
      submitForm(form);
    });
    await flush();
    // Retry exact same prompt with stageTasks: true -> same idempotencyKey.
    await act(async () => {
      submitForm(form);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(2);
    const key1 = String(mockState.dispatchCalls[0]!.idempotencyKey ?? '');
    const key2 = String(mockState.dispatchCalls[1]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key1).success).toBe(true);
    expect(mockState.dispatchCalls[0]!.stageTasks).toBe(true);
    expect(key2).toBe(key1);

    // After success, pending key was cleared so a subsequent run gets a fresh key.
    // This 3rd dispatch fails so pendingKeyRef remains populated before we edit the prompt.
    await act(async () => {
      submitForm(form);
    });
    await flush();
    expect(mockState.dispatchCalls).toHaveLength(3);
    const key3 = String(mockState.dispatchCalls[2]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key3).success).toBe(true);
    expect(key3).not.toBe(key1);

    // Changing the prompt while a pending key is cached rotates the key immediately.
    await act(async () => {
      typeInput(input, 'kiểm tra thử việc sắp hết hạn');
    });
    await act(async () => {
      submitForm(form);
    });
    await flush();
    expect(mockState.dispatchCalls).toHaveLength(4);
    const key4 = String(mockState.dispatchCalls[3]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key4).success).toBe(true);
    expect(key4).not.toBe(key3);

    // Zero "Hỏi Ly" buttons anywhere in the panel.
    expect(container.textContent).not.toContain('Hỏi Ly');
  });

  it('selects and renders aggregate badges for bhxh_gl_reconcile_pack with zero Hoi Ly buttons', async () => {
    const bhxhResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'bhxh_gl_reconcile_pack',
      pack: {
        kind: 'bhxh_gl_reconcile_pack',
        month: '2026-11',
        quarter: '2026-Q4',
        regime: 'tt133',
        mapStatus: 'commentary',
        glAvailable: false,
        frozenRunCount: 1,
        totals: {
          expectedAccrued: '10000000',
          glPeriodCredit: '0',
          glPeriodDebit: '0',
          accrualDelta: '10000000',
          unpaidRemaining: '10000000',
          expectedExpenseDebit: '12000000',
          glExpenseDebit: '0',
          expenseDelta: '12000000',
        },
        proposals: {
          pendingPostingCount: 0,
          approvedPostingCount: 0,
          pendingPaymentCount: 0,
          approvedPaymentCount: 0,
        },
        accounts: [
          {
            accountCode: '334',
            kind: 'wages',
            expectedAccrued: '10000000',
            glPeriodCredit: '0',
            glPeriodDebit: '0',
            accrualDelta: '10000000',
            unpaidRemaining: '10000000',
            status: 'unposted',
          },
        ],
        pitTieOut: {
          quarter: '2026-Q4',
          monthExpectedPit: '500000',
          monthGl3335Credit: '0',
          monthDelta: '500000',
          quarterExpectedPit: '500000',
          quarterGl3335Credit: '0',
          quarterDelta: '500000',
          status: 'unposted',
        },
        funds: [
          {
            fund: 'social',
            accountCode: '3383',
            payrollTotal: '2500000',
            glCredit: '0',
            glDebit: '0',
            delta: '2500000',
            unpaidRemaining: '2500000',
            status: 'unposted',
          },
        ],
        c12: {
          imported: true,
          status: 'confirmed',
          c12Total: '3000000',
          payrollBhxhTotal: '2500000',
          diffTotal: '500000',
          missingCount: 1,
          extraCount: 0,
          diffCount: 1,
        },
        movements: { d02Increase: 1, d02Adjust: 0, d02Decrease: 0, d02Total: 1 },
        tk1ts: { activeEmployeeCount: 2, withInsuranceCount: 1, missingInsuranceCount: 1, erasedCount: 0 },
      },
      summaryVi: 'Đối chiếu sổ cái & BHXH 2026-11: GL 0 lệch/1 chưa hạch toán.',
      summaryEn: 'GL & BHXH reconcile 2026-11: GL 0 mismatch/1 unposted.',
    };
    mockState.dispatchHandler.mockResolvedValueOnce(bhxhResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-bhxh_gl_reconcile_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('bhxh_gl_reconcile_pack');
    const badges = container.querySelector('[data-testid="vy-hr-ops-bhxh-gl-badges"]');
    expect(badges).not.toBeNull();
    expect(badges!.textContent).toContain('TK1-TS');
    expect(badges!.textContent).toContain('C12');
    // Fixture has glAvailable: false, so GL/PIT/338x badges must be suppressed.
    expect(badges!.textContent).not.toContain('05/KK-TNCN vs 3335');
    expect(badges!.textContent).not.toContain('Quỹ 338x');
    expect(container.textContent).not.toContain('Hỏi Ly');

    // Re-run with glAvailable: true and frozenRunCount: 1 on tt133 -> renders GL, PIT, and 338x badges.
    mockState.dispatchHandler.mockResolvedValueOnce({
      ...bhxhResult,
      pack: { ...bhxhResult.pack, glAvailable: true, frozenRunCount: 1, regime: 'tt133' },
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const liveBadges = container.querySelector('[data-testid="vy-hr-ops-bhxh-gl-badges"]')!;
    expect(liveBadges.textContent).toContain('05/KK-TNCN vs 3335');
    expect(liveBadges.textContent).toContain('Quỹ 338x');
    expect(container.textContent).not.toContain('Hỏi Ly');
  });

  it('selects and renders PDPL-safe badges for payroll_variance_review_pack with single-person suppression and zero Hoi Ly buttons', async () => {
    const variancePack: HrVyOpsPayrollVarianceReviewPack = {
      kind: 'payroll_variance_review_pack',
      month: '2026-11',
      hasRun: true,
      runStatus: 'draft',
      hasBaseline: true,
      baselineMonth: '2026-10',
      baselineStatus: 'approved',
      totalsSuppressed: false,
      totals: {
        gross: { current: '60000000', baseline: '50000000', deltaAmount: '10000000', deltaPercent: '20.0' },
        net: { current: '52000000', baseline: '44000000', deltaAmount: '8000000', deltaPercent: '18.2' },
        employerCost: { current: '72000000', baseline: '60000000', deltaAmount: '12000000', deltaPercent: '20.0' },
        employeeInsurance: { current: '6000000', baseline: '5000000', deltaAmount: '1000000', deltaPercent: '20.0' },
        pit: { current: '2000000', baseline: '1000000', deltaAmount: '1000000', deltaPercent: '100.0' },
      },
      headcount: { current: 3, baseline: 3, joiners: 0, leavers: 0, unchanged: 1, flaggedCount: 2 },
      departments: [
        {
          alias: 'D1',
          isUnassigned: false,
          headcountCurrent: 2,
          headcountBaseline: 2,
          suppressed: false,
          deltaNet: '5000000',
          deltaPercent: '16.7',
        },
        {
          alias: 'D2',
          isUnassigned: false,
          headcountCurrent: 1,
          headcountBaseline: 1,
          suppressed: true,
          deltaNet: null,
          deltaPercent: null,
        },
      ],
      suppressedDepartmentCount: 1,
      reasonCounts: [{ reason: 'bonus_or_retro', count: 1 }],
      movers: [{ alias: 'E1', departmentAlias: 'D1', deltaPercent: null, reasons: ['bonus_or_retro'] }],
      suppressedMoverCount: 1,
      totalMoverCount: 1,
      truncated: false,
    };
    const varianceResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'payroll_variance_review_pack',
      pack: variancePack,
      summaryVi: 'Biến động lương 2026-11 so với 2026-10: chênh lệch thực lĩnh 8000000 (18.2%).',
      summaryEn: 'Payroll variance 2026-11 vs 2026-10: net delta 8000000 (18.2%).',
    };
    mockState.dispatchHandler.mockResolvedValueOnce(varianceResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-payroll_variance_review_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('payroll_variance_review_pack');
    const badges = container.querySelector('[data-testid="vy-hr-ops-variance-badges"]');
    expect(badges).not.toBeNull();
    expect(badges!.textContent).toContain('D1: +5000000 (+16.7%)');
    expect(badges!.textContent).toContain('D2: ẩn (bảo vệ PDPL)');
    expect(badges!.textContent).toContain('Thưởng / truy lĩnh: 1');
    expect(container.textContent).not.toContain('Hỏi Ly');

    // Re-run with totalsSuppressed: true -> renders suppressed badge cleanly.
    const emptyMetric = { current: null, baseline: null, deltaAmount: null, deltaPercent: null };
    mockState.dispatchHandler.mockResolvedValueOnce({
      ...varianceResult,
      pack: {
        ...variancePack,
        totalsSuppressed: true,
        totals: {
          gross: emptyMetric,
          net: emptyMetric,
          employerCost: emptyMetric,
          employeeInsurance: emptyMetric,
          pit: emptyMetric,
        },
        headcount: { current: 1, baseline: 1, joiners: 0, leavers: 0, unchanged: 0, flaggedCount: 1 },
        departments: [variancePack.departments[1]!],
        movers: [],
      },
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-variance-badges"]')!;
    expect(suppressedBadges.textContent).toContain('Ẩn tổng tiền');
    expect(suppressedBadges.textContent).not.toContain('52000000');
    expect(container.textContent).not.toContain('Hỏi Ly');

    // Re-run with hasBaseline: false -> hides department delta badges instead of labeling them suppressed.
    mockState.dispatchHandler.mockResolvedValueOnce({
      ...varianceResult,
      pack: {
        ...variancePack,
        hasBaseline: false,
        baselineMonth: null,
        baselineStatus: null,
        departments: [
          {
            ...variancePack.departments[0]!,
            headcountBaseline: 0,
            suppressed: false,
            deltaNet: null,
            deltaPercent: null,
          },
        ],
        suppressedDepartmentCount: 0,
        movers: [],
      },
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const noBaseBadges = container.querySelector('[data-testid="vy-hr-ops-variance-badges"]')!;
    expect(noBaseBadges.textContent).toContain('Chưa có kỳ trước để so sánh');
    expect(noBaseBadges.textContent).not.toContain('bảo vệ PDPL');
  });

  it('selects and renders PDPL-safe badges for timesheet_signoff_and_exceptions_pack with zero Hoi Ly buttons', async () => {
    const tsPack: HrVyOpsTimesheetSignoffExceptionsPack = {
      kind: 'timesheet_signoff_and_exceptions_pack',
      month: '2026-11',
      hasPeriod: true,
      periodStatus: 'published',
      payrollRunStatus: 'draft',
      isGlobalPack: false,
      canLockTimesheet: false,
      signoff: { total: 3, pending: 1, confirmed: 0, disputed: 2, resolved: 0 },
      exceptions: {
        totalBlockers: 5,
        missingCheckoutCount: 1,
        geofenceKioskAnomalyCount: 1,
        pendingCorrectionCount: 0,
        pendingOvertimeCount: 1,
        timesheetDisputeCount: 2,
        retainedLockBlockerCount: 0,
        lateCount: 3,
        earlyLeaveCount: 1,
        snapshotMissingCheckoutCount: 1,
        otCapRiskCount: 1,
        otCapNearRiskCount: 0,
      },
      anomalyKinds: [{ kind: 'geofence_outside', count: 1 }],
      art107Warnings: [{ code: 'monthly_ot_exceeded', count: 1 }],
      departments: [
        {
          alias: 'D1',
          isUnassigned: false,
          headcount: 2,
          suppressed: false,
          pendingCount: 1,
          confirmedCount: 0,
          disputedCount: 1,
          resolvedCount: 0,
          missingCheckoutCount: 1,
          lateCount: 3,
          earlyLeaveCount: 1,
          geofenceKioskAnomalyCount: 1,
          pendingCorrectionCount: 0,
          pendingOvertimeCount: 1,
          art107WarningCount: 1,
        },
        {
          alias: 'D2',
          isUnassigned: false,
          headcount: 1,
          suppressed: true,
          pendingCount: null,
          confirmedCount: null,
          disputedCount: null,
          resolvedCount: null,
          missingCheckoutCount: null,
          lateCount: null,
          earlyLeaveCount: null,
          geofenceKioskAnomalyCount: null,
          pendingCorrectionCount: null,
          pendingOvertimeCount: null,
          art107WarningCount: null,
        },
      ],
      suppressedDepartmentCount: 1,
      truncated: false,
    };
    const tsResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'timesheet_signoff_and_exceptions_pack',
      pack: tsPack,
      summaryVi: 'Bảng công & ngoại lệ 2026-11 (published)',
      summaryEn: 'Timesheet & exceptions 2026-11 (published)',
    };
    mockState.dispatchHandler.mockResolvedValueOnce(tsResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-timesheet_signoff_and_exceptions_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('timesheet_signoff_and_exceptions_pack');
    const badges = container.querySelector('[data-testid="vy-hr-ops-timesheet-badges"]');
    expect(badges).not.toBeNull();
    expect(badges!.textContent).toContain('Đã phát hành');
    expect(badges!.textContent).toContain('Snapshot thiếu check-out: 1');
    expect(badges!.textContent).toContain('Điều 107 >40h/tháng: 1');
    expect(badges!.textContent).toContain('D1: C1 / K1 / T1');
    expect(badges!.textContent).toContain('D2: ẩn (bảo vệ PDPL)');
    expect(container.textContent).not.toContain('Hỏi Ly');
  });

  it('selects and renders PDPL-safe badges for pit_annual_reconcile_pack with suppression and zero Hoi Uy buttons', async () => {
    const pitSuppressedPack: HrVyOpsPitAnnualReconcilePack = {
      kind: 'pit_annual_reconcile_pack',
      taxYear: 2026,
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
        mismatchMonths: 1,
        unpostedMonths: 2,
        partialPaymentMonths: 0,
        matchedMonths: 0,
        notDueMonths: 9,
        frozenRunCount: 3,
      },
      suppressedMonthCount: 2,
      checklist: {
        total: 3,
        eligible: 1,
        authorized: 1,
        pendingAuth: 1,
        declined: 1,
        missing03Tncn: 1,
        erasedCount: 0,
      },
      months: [],
    };
    const pitSuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'pit_annual_reconcile_pack',
      pack: pitSuppressedPack,
      summaryVi: 'Quyết toán TNCN 2026 (05/QTT-TNCN, unposted)',
      summaryEn: 'Annual PIT reconcile 2026 (05/QTT-TNCN, unposted)',
    };
    const pitUnsuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'pit_annual_reconcile_pack',
      pack: {
        ...pitSuppressedPack,
        glAvailable: true,
        status: 'matched',
        totalsSuppressed: false,
        employeePitSuppressed: false,
        suppressedMonthCount: 0,
        totals: {
          employeePitTotal: '5000000',
          contractorPitTotal: '0',
          expectedTotalPit: '5000000',
          gl3335OpeningCredit: '0',
          gl3335OpeningDebit: '0',
          gl3335AnnualCredit: '5000000',
          gl3335AnnualDebit: '5000000',
          gl3335ClosingCredit: '0',
          gl3335ClosingDebit: '0',
          annualDelta: '0',
          unpaidRemaining: '0',
        },
        discrepancies: {
          mismatchMonths: 0,
          unpostedMonths: 0,
          partialPaymentMonths: 0,
          matchedMonths: 2,
          notDueMonths: 10,
          frozenRunCount: 2,
        },
      },
      summaryVi: 'Quyết toán TNCN 2026 (05/QTT-TNCN, matched)',
      summaryEn: 'Annual PIT reconcile 2026 (05/QTT-TNCN, matched)',
    };
    mockState.dispatchHandler
      .mockResolvedValueOnce(pitSuppressedResult)
      .mockResolvedValueOnce(pitUnsuppressedResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-pit_annual_reconcile_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('pit_annual_reconcile_pack');
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-pit-annual-badges"]');
    expect(suppressedBadges).not.toBeNull();
    expect(suppressedBadges!.textContent).toContain('2026');
    expect(suppressedBadges!.textContent).not.toContain('2026: Chưa hạch toán');
    expect(suppressedBadges!.textContent).toContain('Chưa có sổ cái TK 3335');
    expect(suppressedBadges!.textContent).toContain('Ẩn tổng năm (bảo vệ PDPL)');
    expect(suppressedBadges!.textContent).toContain('Chưa kiểm tra sổ cái (3 kỳ lương đã chốt)');
    expect(suppressedBadges!.textContent).toContain('Thiếu 03/TNCN: 1');
    expect(suppressedBadges!.textContent).toContain('Chờ 08/UQ: 1');
    expect(suppressedBadges!.textContent).toContain('Ẩn tháng (PDPL): 2');
    expect(container.textContent).not.toContain('Hỏi Ly');
    expect(container.textContent).not.toContain('Hỏi Uy');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const unsuppressedBadges = container.querySelector('[data-testid="vy-hr-ops-pit-annual-badges"]');
    expect(unsuppressedBadges!.textContent).toContain('2026: Khớp');
    expect(unsuppressedBadges!.textContent).toContain('Thuế TNCN dự kiến: 5000000');
    expect(unsuppressedBadges!.textContent).not.toContain('Ẩn tổng năm');
  });

  it('selects and renders PDPL-safe badges for payroll_budget_and_dept_cost_pack with suppression and zero Hoi Uy buttons', async () => {
    const budgetSuppressedPack: HrVyOpsPayrollBudgetDeptCostPack = {
      kind: 'payroll_budget_and_dept_cost_pack',
      month: '2026-10',
      currency: 'VND',
      budgetAvailable: true,
      budgetTotalsSuppressed: true,
      committedOffersSuppressed: true,
      budgetOrg: {
        hasBudget: true,
        status: 'over_budget',
        actualSource: 'locked_run',
        activeHeadcount: 2,
        committedOfferCount: 1,
        approvedHeadcount: 2,
        budgetCap: '50000000',
        actualPayroll: null,
        committedOffers: null,
        plannedHires: '0',
        actualPlusCommitted: null,
        totalForecast: null,
        varianceVsActual: null,
        varianceVsCommitted: null,
        varianceVsForecast: null,
        utilizationActualPct: null,
        utilizationCommittedPct: null,
        utilizationForecastPct: null,
      },
      cashCliffsSuppressed: true,
      cashCliffCount60d: 0,
      cashCliffReasons: [],
      overBudgetScopeCount: 1,
      nearCapScopeCount: 0,
      budgetDepartments: [],
      budgetBranches: [],
      suppressedBudgetDepartmentCount: 2,
      suppressedBudgetBranchCount: 0,
      deptCost: {
        payrollRunCount: 1,
        hasLockedRun: true,
        totalsSuppressed: true,
        tripExpensesSuppressed: true,
        totalEmployeeCount: 2,
        grossPay: null,
        employerInsurance: null,
        employerUnionFee: null,
        employerCost: null,
        approvedTripExpenses: null,
        totalPersonnelCost: null,
        departments: [],
        suppressedDepartmentCount: 2,
        accountAllocations: [
          {
            payFunction: 'sales',
            accountCode: 'TT133: 6421 / TT99: 6411',
            employeeCount: 1,
            suppressed: true,
            grossPay: null,
            employerInsuranceAndUnion: null,
            totalPersonnelCost: null,
          },
        ],
        suppressedAllocationCount: 1,
      },
      truncated: false,
    };
    const budgetSuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'payroll_budget_and_dept_cost_pack',
      pack: budgetSuppressedPack,
      summaryVi: 'Ngân sách & chi phí phòng ban 2026-10 (over_budget)',
      summaryEn: 'Budget & dept cost 2026-10 (over_budget)',
    };
    const budgetUnsuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'payroll_budget_and_dept_cost_pack',
      pack: {
        ...budgetSuppressedPack,
        budgetTotalsSuppressed: false,
        committedOffersSuppressed: false,
        suppressedBudgetDepartmentCount: 0,
        budgetOrg: {
          ...budgetSuppressedPack.budgetOrg,
          status: 'within_budget',
          actualPayroll: '120000000',
          committedOffers: '0',
          actualPlusCommitted: '120000000',
          totalForecast: '120000000',
          varianceVsActual: '80000000',
          varianceVsCommitted: '80000000',
          varianceVsForecast: '80000000',
          utilizationActualPct: '60.00',
          utilizationCommittedPct: '60.00',
          utilizationForecastPct: '60.00',
        },
        overBudgetScopeCount: 0,
        cashCliffsSuppressed: false,
        cashCliffCount60d: 1,
        cashCliffReasons: ['planned_hires'],
        deptCost: {
          ...budgetSuppressedPack.deptCost,
          totalsSuppressed: false,
          tripExpensesSuppressed: false,
          grossPay: '100000000',
          employerInsurance: '18000000',
          employerUnionFee: '2000000',
          employerCost: '120000000',
          approvedTripExpenses: '0',
          totalPersonnelCost: '120000000',
          suppressedDepartmentCount: 0,
          accountAllocations: [
            {
              payFunction: 'admin',
              accountCode: 'TT133: 6422 / TT99: 6421',
              employeeCount: 3,
              suppressed: false,
              grossPay: '100000000',
              employerInsuranceAndUnion: '20000000',
              totalPersonnelCost: '120000000',
            },
          ],
          suppressedAllocationCount: 0,
        },
      },
      summaryVi: 'Ngân sách & chi phí phòng ban 2026-10 (within_budget)',
      summaryEn: 'Budget & dept cost 2026-10 (within_budget)',
    };
    const budgetOffersOnlySuppressedPack: HrVyOpsPayrollBudgetDeptCostPack = {
      ...budgetSuppressedPack,
      budgetTotalsSuppressed: false,
      committedOffersSuppressed: true,
      budgetOrg: {
        ...budgetSuppressedPack.budgetOrg,
        hasBudget: true,
        status: 'no_budget',
        varianceVsActual: '80000000',
      },
    };
    const budgetOffersOnlySuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'payroll_budget_and_dept_cost_pack',
      pack: budgetOffersOnlySuppressedPack,
      summaryVi: 'Ngân sách & chi phí phòng ban 2026-10',
      summaryEn: 'Budget & dept cost 2026-10',
    };
    const budgetOffersOnlyNoBudgetResult: HrVyOpsDispatchResult = {
      ...budgetOffersOnlySuppressedResult,
      pack: {
        ...budgetOffersOnlySuppressedPack,
        budgetOrg: {
          ...budgetOffersOnlySuppressedPack.budgetOrg,
          hasBudget: false,
          status: 'no_budget',
          varianceVsActual: null,
        },
      },
    };
    mockState.dispatchHandler
      .mockResolvedValueOnce(budgetSuppressedResult)
      .mockResolvedValueOnce(budgetOffersOnlySuppressedResult)
      .mockResolvedValueOnce(budgetOffersOnlyNoBudgetResult)
      .mockResolvedValueOnce(budgetUnsuppressedResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-payroll_budget_and_dept_cost_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('payroll_budget_and_dept_cost_pack');
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-budget-cost-badges"]');
    expect(suppressedBadges).not.toBeNull();
    expect(suppressedBadges!.textContent).toContain('Ẩn tổng ngân sách (bảo vệ PDPL)');
    expect(suppressedBadges!.textContent).toContain('Ẩn tổng offer đã cam kết (bảo vệ PDPL)');
    expect(suppressedBadges!.textContent).toContain('Mốc đột biến 60 ngày: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).not.toContain('Mốc đột biến 60 ngày: 0');
    expect(suppressedBadges!.textContent).toContain('Ẩn tổng chi phí phòng ban (bảo vệ PDPL)');
    expect(suppressedBadges!.textContent).toContain('TT133: 6421 / TT99: 6411: ẩn (bảo vệ PDPL)');
    expect(suppressedBadges!.textContent).toContain('Ẩn phạm vi (PDPL): 4');
    expect(container.textContent).not.toContain('Hỏi Ly');
    expect(container.textContent).not.toContain('Hỏi Uy');

    // When committedOffersSuppressed is true while budgetTotalsSuppressed is false, hide the status
    // behind a PDPL suppressed badge so neither a false "Chưa đặt hạn mức" nor hasBudget leaks (#14282).
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const offersOnlyBadges = container.querySelector('[data-testid="vy-hr-ops-budget-cost-badges"]')!;
    expect(offersOnlyBadges.textContent).toContain('Ngân sách: ẩn (PDPL)');
    expect(offersOnlyBadges.textContent).not.toContain('Chưa đặt hạn mức');
    expect(offersOnlyBadges.textContent).toContain('Chênh lệch: +80000000 VND');
    expect(offersOnlyBadges.textContent).toContain('Ẩn tổng offer đã cam kết (bảo vệ PDPL)');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const offersOnlyNoBudgetBadges = container.querySelector('[data-testid="vy-hr-ops-budget-cost-badges"]')!;
    expect(offersOnlyNoBudgetBadges.textContent).toContain('Ngân sách: ẩn (PDPL)');
    expect(offersOnlyNoBudgetBadges.textContent).not.toContain('Chưa đặt hạn mức');
    expect(offersOnlyNoBudgetBadges.textContent).not.toContain('Chênh lệch:');
    expect(offersOnlyNoBudgetBadges.textContent).toContain('Ẩn tổng offer đã cam kết (bảo vệ PDPL)');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const unsuppressedBadges = container.querySelector('[data-testid="vy-hr-ops-budget-cost-badges"]');
    expect(unsuppressedBadges!.textContent).toContain('Mốc đột biến 60 ngày: 1');
    expect(unsuppressedBadges!.textContent).toContain('Ngân sách: Trong hạn mức');
    expect(unsuppressedBadges!.textContent).toContain('Chênh lệch: +80000000 VND');
    expect(unsuppressedBadges!.textContent).toContain('Chi phí lương đã chốt: 120000000 VND');
    expect(unsuppressedBadges!.textContent).toContain('TT133: 6422 / TT99: 6421: 120000000');
  });

  it('selects and renders PDPL-safe badges for contractors_and_recruiting_pipeline_pack with suppression and zero Hoi Uy buttons (#14300)', async () => {
    const crSuppressedPack: HrVyOpsContractorsRecruitingPack = {
      kind: 'contractors_and_recruiting_pipeline_pack',
      month: '2026-10',
      taxYear: 2026,
      currency: 'VND',
      isGlobalPack: false,
      contractors: {
        activeContractorsCount: 3,
        residentActiveCount: 3,
        nonResidentActiveCount: 0,
        missingTaxCodeCount: 1,
        activeCommitment08Count: 1,
        missingCommitment08Count: 2,
        missingCommitment08WithUnpaidCount: 2,
        splitPaymentWarningPayoutCount: 1,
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
            payoutCount: 1,
            contractorCount: 1,
            suppressed: true,
            grossAmount: null,
            pitAmount: null,
            netAmount: null,
          },
          approvedUnpaid: {
            payoutCount: 2,
            contractorCount: 2,
            suppressed: false,
            grossAmount: '50000000',
            pitAmount: '5000000',
            netAmount: '45000000',
          },
          totalUnpaid: {
            payoutCount: 3,
            contractorCount: 3,
            suppressed: true,
            grossAmount: null,
            pitAmount: null,
            netAmount: null,
          },
        },
      },
      recruiting: {
        openRolesCount: 2,
        activeCandidatesCount: 6,
        stages: {
          applied: 2,
          screening: 2,
          interview: 1,
          offer: 1,
          hired: 1,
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
        erasedExcludedCount: 1,
        timeToHire: {
          sampleSize: 1,
          suppressed: true,
          avgDays: null,
          medianDays: null,
        },
      },
      truncated: false,
    };
    const crSuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'contractors_and_recruiting_pipeline_pack',
      pack: crSuppressedPack,
      summaryVi: 'CTV & tuyển dụng 2026-10',
      summaryEn: 'Contractors & recruiting 2026-10',
    };
    const crUnsuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'contractors_and_recruiting_pipeline_pack',
      pack: {
        ...crSuppressedPack,
        contractors: {
          ...crSuppressedPack.contractors,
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
              payoutCount: 2,
              contractorCount: 2,
              suppressed: false,
              grossAmount: '50000000',
              pitAmount: '5000000',
              netAmount: '45000000',
            },
            totalUnpaid: {
              payoutCount: 4,
              contractorCount: 4,
              suppressed: false,
              grossAmount: '70000000',
              pitAmount: '7000000',
              netAmount: '63000000',
            },
          },
        },
        recruiting: {
          ...crSuppressedPack.recruiting,
          timeToHire: {
            sampleSize: 3,
            suppressed: false,
            avgDays: '14.5',
            medianDays: '12.0',
          },
        },
      },
      summaryVi: 'CTV & tuyển dụng 2026-10',
      summaryEn: 'Contractors & recruiting 2026-10',
    };
    mockState.dispatchHandler
      .mockResolvedValueOnce(crSuppressedResult)
      .mockResolvedValueOnce(crUnsuppressedResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-contractors_and_recruiting_pipeline_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('contractors_and_recruiting_pipeline_pack');
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-contractors-recruiting-badges"]');
    expect(suppressedBadges).not.toBeNull();
    expect(suppressedBadges!.textContent).toContain('CTV hoạt động: 3');
    expect(suppressedBadges!.textContent).toContain('Thiếu 08/CK-TNCN: 2');
    expect(suppressedBadges!.textContent).toContain('Chi trả nháp: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Đã duyệt chưa chi: 2 (45000000 VND)');
    expect(suppressedBadges!.textContent).toContain('Tổng chưa chi: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Vòng quá hạn SLA: 1');
    expect(suppressedBadges!.textContent).toContain('Phiếu đánh giá trễ: 1');
    expect(suppressedBadges!.textContent).toContain('Offer sắp hết hạn: 1');
    expect(suppressedBadges!.textContent).toContain('Thời gian tuyển: ẩn (PDPL)');
    expect(container.textContent).not.toContain('Hỏi Ly');
    expect(container.textContent).not.toContain('Hỏi Uy');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const unsuppressedBadges = container.querySelector('[data-testid="vy-hr-ops-contractors-recruiting-badges"]');
    expect(unsuppressedBadges!.textContent).toContain('Chi trả nháp: 2 (18000000 VND)');
    expect(unsuppressedBadges!.textContent).toContain('Thời gian tuyển TB: 14.5 ngày');
  });

  it('selects and renders PDPL-safe badges for offboarding_expenses_and_commission_pack with suppression and zero Hoi <name> buttons (#14336)', async () => {
    const oecSuppressedPack: HrVyOpsOffboardingExpensesCommissionPack = {
      kind: 'offboarding_expenses_and_commission_pack',
      month: '2026-10',
      currency: 'VND',
      isGlobalPack: false,
      offboarding: {
        employeeCount: 1,
        readyCount: 0,
        blockedCount: 1,
        erasedExcludedCount: 1,
        settlementSuppressed: true,
        estimatedFinalPayNet: null,
        unreturnedAssetsCount: 1,
        pendingTasksCount: 1,
        pendingExitJourneyItemsCount: 0,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 0,
        unsyncedSettlementCount: 0,
        cert03IssuedCount: 0,
        cert03EligibleCount: 0,
        cert03MissingTaxCodeCount: 1,
        d02ReadyCount: 0,
        d02NeedsInsuranceNoCount: 1,
        d02ReportedCount: 0,
      },
      staffExpenses: {
        erasedExcludedCount: 0,
        missingVatAboveThresholdCount: 1,
        softCapsSuppressed: true,
        softCapAlertCount: 0,
        softCapExceededCount: 0,
        duplicateFlaggedCount: 2,
        invoiceTupleDuplicateCount: 2,
        receiptShaDuplicateCount: 0,
        vendorTupleDuplicateCount: 0,
        buckets: {
          draft: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
          submitted: { claimCount: 1, employeeCount: 1, suppressed: true, amount: null },
          approvedUnsettled: { claimCount: 2, employeeCount: 2, suppressed: false, amount: '2000000' },
          approvedSettled: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
          totalActive: { claimCount: 3, employeeCount: 3, suppressed: true, amount: null },
        },
      },
      salesCommissions: {
        erasedExcludedCount: 0,
        rejectedCount: 0,
        cancelledCount: 0,
        clawbackDraftCount: 1,
        clawbackApprovedCount: 1,
        buckets: {
          draftCommission: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
          draftClawback: { lineCount: 1, employeeCount: 1, suppressed: true, amount: null },
          approvedSynced: { lineCount: 1, employeeCount: 1, suppressed: true, amount: null },
          approvedUnsynced: { lineCount: 2, employeeCount: 2, suppressed: false, amount: '6000000' },
          totalApproved: { lineCount: 3, employeeCount: 3, suppressed: true, amount: null },
        },
      },
      truncated: false,
    };
    const oecSuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'offboarding_expenses_and_commission_pack',
      pack: oecSuppressedPack,
      summaryVi: 'Nghỉ việc, hoàn ứng & hoa hồng 2026-10',
      summaryEn: 'Offboarding, expenses & commission 2026-10',
    };
    const oecUnsuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'offboarding_expenses_and_commission_pack',
      pack: {
        ...oecSuppressedPack,
        currency: 'USD',
        offboarding: {
          ...oecSuppressedPack.offboarding,
          employeeCount: 2,
          settlementSuppressed: false,
          estimatedFinalPayNet: '3000.00',
        },
        staffExpenses: {
          ...oecSuppressedPack.staffExpenses,
          softCapsSuppressed: false,
          softCapAlertCount: 1,
          softCapExceededCount: 1,
          buckets: {
            draft: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0.00' },
            submitted: { claimCount: 2, employeeCount: 2, suppressed: false, amount: '15.00' },
            approvedUnsettled: { claimCount: 2, employeeCount: 2, suppressed: false, amount: '20.50' },
            approvedSettled: { claimCount: 0, employeeCount: 0, suppressed: false, amount: '0.00' },
            totalActive: { claimCount: 4, employeeCount: 3, suppressed: false, amount: '35.50' },
          },
        },
        salesCommissions: {
          ...oecSuppressedPack.salesCommissions,
          buckets: {
            draftCommission: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            draftClawback: { lineCount: 0, employeeCount: 0, suppressed: false, amount: '0' },
            approvedSynced: { lineCount: 2, employeeCount: 2, suppressed: false, amount: '5000000' },
            approvedUnsynced: { lineCount: 2, employeeCount: 2, suppressed: false, amount: '6000000' },
            totalApproved: { lineCount: 4, employeeCount: 3, suppressed: false, amount: '11000000' },
          },
        },
      },
      summaryVi: 'Nghỉ việc, hoàn ứng & hoa hồng 2026-10',
      summaryEn: 'Offboarding, expenses & commission 2026-10',
    };
    mockState.dispatchHandler
      .mockResolvedValueOnce(oecSuppressedResult)
      .mockResolvedValueOnce(oecUnsuppressedResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-offboarding_expenses_and_commission_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('offboarding_expenses_and_commission_pack');
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-offboarding-expenses-badges"]');
    expect(suppressedBadges).not.toBeNull();
    expect(suppressedBadges!.textContent).toContain('Nghỉ việc đã công bố: 1 (1 bị chặn)');
    expect(suppressedBadges!.textContent).toContain('Ước tính lương cuối: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Chi phí đang mở: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Cảnh báo hạn mức mềm: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Cảnh báo trùng chi phí: 2');
    expect(suppressedBadges!.textContent).toContain('Hoa hồng đã duyệt: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Truy thu hoa hồng: 1 nháp / 1 đã duyệt');
    expect(container.textContent).not.toContain('Hỏi Ly');
    expect(container.textContent).not.toContain('Hỏi Uy');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const unsuppressedBadges = container.querySelector('[data-testid="vy-hr-ops-offboarding-expenses-badges"]');
    expect(unsuppressedBadges!.textContent).toContain('Ước tính lương cuối: 3000.00 USD');
    expect(unsuppressedBadges!.textContent).toContain('Chi phí đang mở: 4 (35.50 USD)');
    expect(unsuppressedBadges!.textContent).toContain('Hạn mức mềm: 1 cảnh báo / 1 vượt');
    expect(unsuppressedBadges!.textContent).toContain('Hoa hồng đã duyệt: 4 (11000000 VND)');
  });

  it('selects and renders PDPL-safe badges for certificates_and_discipline_compliance_pack with suppression and zero Hoi <name> buttons (#14414)', async () => {
    const cdSuppressedPack: HrVyOpsCertificatesDisciplinePack = {
      kind: 'certificates_and_discipline_compliance_pack',
      horizonDays: 60,
      isGlobalPack: false,
      certificates: {
        activeEmployeeCount: 3,
        erasedExcludedCount: 1,
        validSuppressed: false,
        validCount: 3,
        expired: { suppressed: true, recordCount: null, employeeCount: null },
        expiredMandatory: { suppressed: true, recordCount: null, employeeCount: null },
        expiringWithinHorizon: { suppressed: true, recordCount: null, employeeCount: null },
        expiring30d: { suppressed: true, recordCount: null, employeeCount: null },
        expiring60d: { suppressed: true, recordCount: null, employeeCount: null },
        missingEvidence: { suppressed: false, recordCount: 3, employeeCount: 2 },
        missingEvidenceMandatory: { suppressed: true, recordCount: null, employeeCount: null },
        employeesWithoutValidCert: { suppressed: true, recordCount: null, employeeCount: null },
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
    };
    const cdSuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'certificates_and_discipline_compliance_pack',
      pack: cdSuppressedPack,
      summaryVi: 'Chứng chỉ & kỷ luật (60 ngày): ẩn (PDPL)',
      summaryEn: 'Certificates & discipline (60d): suppressed (PDPL)',
    };
    const cdUnsuppressedResult: HrVyOpsDispatchResult = {
      ...okResult,
      kind: 'certificates_and_discipline_compliance_pack',
      pack: {
        ...cdSuppressedPack,
        certificates: {
          ...cdSuppressedPack.certificates,
          expired: { suppressed: false, recordCount: 2, employeeCount: 2 },
          expiredMandatory: { suppressed: false, recordCount: 2, employeeCount: 2 },
          expiringWithinHorizon: { suppressed: false, recordCount: 3, employeeCount: 2 },
          employeesWithoutValidCert: { suppressed: false, recordCount: 2, employeeCount: 2 },
          suppressedCategoryCount: 0,
        },
        discipline: {
          ...cdSuppressedPack.discipline,
          suppressed: false,
          active: { suppressed: false, recordCount: 2, employeeCount: 2 },
          expungementDueNow: { suppressed: false, recordCount: 2, employeeCount: 2 },
          expungementUpcoming: { suppressed: false, recordCount: 0, employeeCount: 0 },
          missingHearingMetadata: { suppressed: false, recordCount: 2, employeeCount: 2 },
          suppressedFormCount: 0,
        },
      },
      summaryVi: 'Chứng chỉ & kỷ luật (60 ngày)',
      summaryEn: 'Certificates & discipline (60d)',
    };
    mockState.dispatchHandler
      .mockResolvedValueOnce(cdSuppressedResult)
      .mockResolvedValueOnce(cdUnsuppressedResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-hr-ops-pack-certificates_and_discipline_compliance_pack"]')!;
    const runBtn = container.querySelector('[data-testid="vy-hr-ops-run-selected"]')!;

    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(1);
    expect(mockState.dispatchCalls[0]!.kind).toBe('certificates_and_discipline_compliance_pack');
    const suppressedBadges = container.querySelector('[data-testid="vy-hr-ops-certs-discipline-badges"]');
    expect(suppressedBadges).not.toBeNull();
    expect(suppressedBadges!.textContent).toContain('Chứng chỉ hết hạn: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Chứng chỉ sắp hết hạn: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Thiếu tệp minh chứng: 3');
    expect(suppressedBadges!.textContent).toContain('Nhóm chứng chỉ ẩn (PDPL): 2');
    expect(suppressedBadges!.textContent).toContain('Đến hạn xóa kỷ luật Điều 126: ẩn (PDPL)');
    expect(suppressedBadges!.textContent).toContain('Hình thức kỷ luật ẩn (PDPL): 1');
    expect(container.textContent).not.toContain('Hỏi Ly');
    expect(container.textContent).not.toContain('Hỏi Uy');

    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    const unsuppressedBadges = container.querySelector('[data-testid="vy-hr-ops-certs-discipline-badges"]');
    expect(unsuppressedBadges!.textContent).toContain('Chứng chỉ hết hạn: 2');
    expect(unsuppressedBadges!.textContent).toContain('Sắp hết hạn (60 ngày): 3');
    expect(unsuppressedBadges!.textContent).toContain('Chưa có chứng chỉ hoàn thành còn hiệu lực: 2');
    expect(unsuppressedBadges!.textContent).toContain('Đến hạn xóa kỷ luật Điều 126: 2');
    expect(unsuppressedBadges!.textContent).toContain('Thiếu biên bản họp kỷ luật: 2');
  });
});
