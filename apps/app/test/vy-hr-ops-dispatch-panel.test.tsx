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
  type HrVyOpsDispatchResult,
  type HrVyOpsPayrollVarianceReviewPack,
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
});
