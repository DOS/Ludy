// SPDX-License-Identifier: AGPL-3.0-only
// Stage 30 S30-2 UI/UX craft tests for /hr/my and /hr/payroll (#9204):
// optimistic L1 approve/reject + toast + rollback, zero-CLS shape-matched skeletons,
// non-manager isolation, SegmentedControl, stacked variance breakdown, Bento hierarchy,
// smooth payroll close hub progress & active-gate highlight, arrival highlight cue,
// Tabs variant="line", Button loading states, and VI/EN i18n craft guards.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrApprovalsBatchDecide,
  HrApprovalsBatchDecideResult,
  HrCoworkerExplained,
  HrCoworkerFlagged,
  HrCoworkerPrepared,
  HrPayrollCloseHubResult,
  HrPayslip,
  HrRunSheet,
  HrSelfHubReadResult,
  HrSelfProfile,
  HrTeamManagerConsoleResult,
  HrTeamManagerQueueItem,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  currentOrg: 'demo-org' as string | null,
  readConsoleImpl: null as null | (() => Promise<HrTeamManagerConsoleResult>),
  batchDecideImpl: null as null | ((input: HrApprovalsBatchDecide) => Promise<HrApprovalsBatchDecideResult>),
  coworkerPrepareImpl: null as null | (() => Promise<HrCoworkerPrepared>),
  coworkerFlagImpl: null as null | (() => Promise<HrCoworkerFlagged>),
  coworkerExplainImpl: null as null | (() => Promise<HrCoworkerExplained>),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'], aiEnabled: false }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance'],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, params, ...rest }: Record<string, unknown>) => {
    const p = (params ?? {}) as Record<string, string>;
    const href = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => p[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/toast.ts')>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      testState.toastSpy(...args);
      return actual.toast(...args);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            if (joined === 'hr.team.managerConsole.read') {
              return {
                queryKey: [...path, opts?.input ?? {}],
                queryFn: async () => {
                  if (testState.readConsoleImpl) return testState.readConsoleImpl();
                  return new Promise<HrTeamManagerConsoleResult>(() => undefined);
                },
              };
            }
            if (joined === 'hr.team.managerConsole.aiStatus') {
              return {
                queryKey: [...path, opts?.input ?? {}],
                queryFn: async () => ({ aiStopped: false, aiBudgetSpent: false }),
              };
            }
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: () => new Promise(() => undefined),
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        approvals: {
          batchDecide: async (input: HrApprovalsBatchDecide) => {
            if (!testState.batchDecideImpl) {
              throw new Error('batchDecideImpl not configured');
            }
            return testState.batchDecideImpl(input);
          },
        },
        payroll: {
          coworker: {
            prepare: async () => {
              if (testState.coworkerPrepareImpl) return testState.coworkerPrepareImpl();
              return new Promise<HrCoworkerPrepared>(() => undefined);
            },
            flag: async () => {
              if (testState.coworkerFlagImpl) return testState.coworkerFlagImpl();
              return new Promise<HrCoworkerFlagged>(() => undefined);
            },
            explain: async () => {
              if (testState.coworkerExplainImpl) return testState.coworkerExplainImpl();
              return new Promise<HrCoworkerExplained>(() => undefined);
            },
          },
        },
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    uploadFiles: vi.fn(),
    fetchFile: vi.fn(),
    takeOrgLeftNotice: () => null,
    getCurrentOrg: () => testState.currentOrg,
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 registers event listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  HrTeamManagerConsolePanel,
  applyOptimisticTeamConsoleDecision,
  buildCoverageScrollMask,
  computeCoverageScrollFade,
} = await import('../src/components/hr/HrTeamManagerConsolePanel.tsx');
const { HrSelfServiceHubPanel } = await import('../src/components/hr/HrSelfServiceHubPanel.tsx');
const {
  HrPayrollCloseHubPanel,
  resolveActiveCloseGateId,
} = await import('../src/components/hr/HrPayrollCloseHubPanel.tsx');
const { scrollAndHighlightTarget } = await import('../src/components/hr/hr-scroll-arrival.ts');
const { HrSelfServicePage } = await import('../src/routes/hr-my.tsx');
const { HrPayrollContent, Sheet } = await import('../src/routes/hr-payroll.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { currentToasts, dismissToast } = await import('../src/lib/toast.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  maxAttempts = 60,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const LE_ID = '00000000-0000-7000-8000-000000009201';
const DEPT_A = '00000000-0000-7000-8000-000000009202';
const DEPT_B = '00000000-0000-7000-8000-000000009203';
const EMP_1 = '00000000-0000-7000-8000-000000009204';
const EMP_2 = '00000000-0000-7000-8000-000000009205';
const LEAVE_CLEAN_ID = '00000000-0000-7000-8000-000000009211';
const OT_EXCEED_ID = '00000000-0000-7000-8000-000000009212';
const CORR_CLEAN_ID = '00000000-0000-7000-8000-000000009213';
const RUN_ID = '00000000-0000-7000-8000-000000009220';
const LINE_ID = '00000000-0000-7000-8000-000000009221';

function makeQueue(): HrTeamManagerQueueItem[] {
  return [
    {
      id: LEAVE_CLEAN_ID,
      kind: 'leave_request',
      subKind: 'annual_leave',
      employeeId: EMP_1,
      employeeName: 'Lê Văn An',
      employeeCode: 'NV-001',
      departmentId: DEPT_A,
      departmentName: 'Kinh doanh',
      submittedAt: '2026-12-15T08:00:00.000Z',
      summary: 'Nghỉ phép năm 1 ngày',
      dateRange: { startOn: '2026-12-20', endOn: '2026-12-20' },
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isSelfBlocked: false,
      hasCoverageOverlap: false,
      exceedsOtCap: false,
      cleanBatchEligible: true,
      attentionFlags: [],
      approvalPayload: { kind: 'leave_request', id: LEAVE_CLEAN_ID },
    },
    {
      id: OT_EXCEED_ID,
      kind: 'overtime_request',
      subKind: 'weekday',
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      employeeCode: 'NV-002',
      departmentId: DEPT_A,
      departmentName: 'Kinh doanh',
      submittedAt: '2026-12-15T07:30:00.000Z',
      summary: 'Tăng ca 16h',
      dateRange: { startOn: '2026-12-17', endOn: '2026-12-17' },
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isSelfBlocked: false,
      hasCoverageOverlap: false,
      exceedsOtCap: true,
      cleanBatchEligible: false,
      attentionFlags: ['exceeds_annual_ot_cap'],
      approvalPayload: { kind: 'overtime_request', id: OT_EXCEED_ID },
    },
    {
      id: CORR_CLEAN_ID,
      kind: 'attendance_correction',
      subKind: 'missed_checkout',
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      employeeCode: 'NV-002',
      departmentId: DEPT_B,
      departmentName: 'Vận hành',
      submittedAt: '2026-12-15T07:00:00.000Z',
      summary: 'Giải trình công',
      dateRange: { startOn: '2026-12-15', endOn: '2026-12-15' },
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isSelfBlocked: false,
      hasCoverageOverlap: false,
      exceedsOtCap: false,
      cleanBatchEligible: true,
      attentionFlags: [],
      approvalPayload: { kind: 'attendance_correction', id: CORR_CLEAN_ID },
    },
  ];
}

function sampleConsoleData(
  overrides: Partial<HrTeamManagerConsoleResult> = {},
): HrTeamManagerConsoleResult {
  const queue = overrides.pendingQueue ?? makeQueue();
  return {
    managesTeam: true,
    asOfDate: '2026-12-15',
    departments: [
      {
        id: DEPT_A,
        legalEntityId: LE_ID,
        name: 'Kinh doanh',
        activeHeadcount: 8,
        pendingCount: 2,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
      },
      {
        id: DEPT_B,
        legalEntityId: LE_ID,
        name: 'Vận hành',
        activeHeadcount: 5,
        pendingCount: 1,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
      },
    ],
    selectedDepartmentId: null,
    kpis: {
      pendingCount: queue.length,
      cleanBatchEligibleCount: queue.filter((q) => q.cleanBatchEligible).length,
      highRiskDaysCount: 1,
      watchDaysCount: 1,
      otCapWatchCount: 1,
    },
    coverageStrip: [
      {
        date: '2026-12-17',
        dayAlias: 'D1',
        activeHeadcount: 8,
        approvedAbsenceCount: 3,
        pendingLeaveCount: 0,
        coveragePct: 62,
        projectedCoveragePct: 62,
        riskLevel: 'risk',
      },
      {
        date: '2026-12-18',
        dayAlias: 'D2',
        activeHeadcount: 8,
        approvedAbsenceCount: 1,
        pendingLeaveCount: 0,
        coveragePct: 87,
        projectedCoveragePct: 87,
        riskLevel: 'watch',
      },
    ],
    pendingQueue: queue,
    otCapWatch: [],
    ...overrides,
  };
}

function sampleSelfHubData(): HrSelfHubReadResult {
  return {
    linked: true,
    taxYear: 2026,
    asOf: '2026-12-15',
    payslipVariance: {
      hasComparison: true,
      current: {
        lineId: LINE_ID,
        runId: RUN_ID,
        month: '2026-11',
        gross: '22000000.00',
        baseWage: '18000000.00',
        allowances: '2000000.00',
        overtimeAndNight: '1000000.00',
        bonusAndRetro: '1000000.00',
        employeeInsurance: '1890000.00',
        pit: '500000.00',
        deductions: '0.00',
        expenseReimbursement: '0.00',
        net: '19610000.00',
      },
      previous: {
        lineId: '00000000-0000-7000-8000-000000009222',
        runId: '00000000-0000-7000-8000-000000009223',
        month: '2026-10',
        gross: '20000000.00',
        baseWage: '18000000.00',
        allowances: '2000000.00',
        overtimeAndNight: '0.00',
        bonusAndRetro: '0.00',
        employeeInsurance: '1890000.00',
        pit: '400000.00',
        deductions: '0.00',
        expenseReimbursement: '0.00',
        net: '17710000.00',
      },
      deltas: {
        gross: '2000000.00',
        baseWage: '0.00',
        allowances: '0.00',
        overtimeAndNight: '1000000.00',
        bonusAndRetro: '1000000.00',
        employeeInsurance: '0.00',
        pit: '100000.00',
        deductions: '0.00',
        expenseReimbursement: '0.00',
        net: '1900000.00',
      },
      direction: 'up',
      netChangePct: '10.7',
      grossChangePct: '10.0',
      drivers: ['overtime_changed', 'bonus_retro_changed'],
      unconfirmedCount: 1,
      disputedCount: 0,
    },
    pitSummary: {
      taxYear: 2026,
      approvedMonthsCount: 11,
      grossYtd: '220000000.00',
      employeeInsuranceYtd: '20790000.00',
      taxableIncomeYtd: '199210000.00',
      pitWithheldYtd: '4800000.00',
      netYtd: '194420000.00',
      eligibilityStatus: 'eligible',
      authorizationStatus: 'authorized',
      singleIncomeAttested: true,
      continuous12m: true,
      certificate03Issued: true,
      certificate03Ref: '03TNCN-2026-0100',
      electronicCertificateNote: 'Chứng từ khấu trừ thuế TNCN điện tử mẫu 03/TNCN.',
      notSentNotice: 'Chưa nộp cơ quan thuế.',
    },
    onboardingProfile: {
      hasNationalId: true,
      hasTaxCode: true,
      hasInsuranceNumber: true,
      hasBankAccount: true,
      latestOnboarding: null,
      mandatoryDocuments: {
        totalRequired: 4,
        verifiedCount: 4,
        pendingCount: 0,
        expiredCount: 0,
        missingKinds: [],
      },
      pendingProfileChangeCount: 0,
      latestProfileChangeStatus: null,
      pendingLetterRequestCount: 0,
      latestLetterRequestStatus: null,
      pendingPolicyCount: 0,
    },
    readiness: {
      scorePct: 80,
      pendingActionCount: 1,
      actionItems: [
        {
          kind: 'unconfirmed_payslips',
          severity: 'medium',
          count: 1,
          targetTab: 'pay',
          targetAnchor: '#hr-my-payslips',
        },
      ],
    },
  };
}

function sampleCloseHubData(): HrPayrollCloseHubResult {
  return {
    month: '2026-11',
    legalEntityId: LE_ID,
    legalEntityName: 'Công ty TNHH Ludy',
    overallStatus: 'blocked',
    completedStagesCount: 2,
    readinessPct: 33,
    blockingCount: 1,
    warningCount: 1,
    steps: [
      {
        id: 'run_approval',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-sheet',
      },
      {
        id: 'preclose_inputs',
        status: 'done',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/attendance',
        targetSectionAnchor: '#hr-attendance-tabpanel-approvals',
      },
      {
        id: 'gl_reconcile',
        status: 'blocked',
        blockingCount: 1,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-gl-reconcile',
      },
      {
        id: 'bhxh_c12',
        status: 'warning',
        blockingCount: 0,
        warningCount: 1,
        targetRoute: '/hr/declarations',
        targetSectionAnchor: '#hr-declarations-bhxh',
      },
      {
        id: 'disbursement_bank',
        status: 'pending',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-disbursement',
      },
      {
        id: 'payslip_delivery',
        status: 'pending',
        blockingCount: 0,
        warningCount: 0,
        targetRoute: '/hr/payroll',
        targetSectionAnchor: '#hr-payroll-payslips',
      },
    ],
    gates: {
      runApproval: {
        runState: 'approved',
        runId: RUN_ID,
        headcount: 5,
        refusedLinesCount: 0,
        totals: {
          gross: '100000000.00',
          employeeInsurance: '10500000.00',
          pit: '2000000.00',
          net: '87500000.00',
          employerCost: '121500000.00',
        },
        hasPriorApprovedRun: false,
        varianceWarningCount: 0,
        varianceAnomalyCount: 0,
      },
      precloseInputs: {
        pendingLeaveCount: 0,
        pendingOvertimeCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        timesheetPeriodStatus: 'locked',
        timesheetFrozen: true,
        unsettledOffboardingCount: 0,
      },
      glReconcile: {
        status: 'unposted',
        voucherPosted: false,
        glTotalDelta: '0.00',
      },
      bhxhC12: {
        status: 'missing_c12',
        c12Imported: false,
        c12TotalDelta: '0.00',
        d02MovementCount: 0,
        missingInsuranceNumberCount: 0,
      },
      disbursementBank: {
        payableCount: 5,
        bankReadyCount: 5,
        missingBankCount: 0,
        hasBankTemplate: true,
        paymentVoucherStatus: 'unpaid',
      },
      payslipDelivery: {
        publishedCount: 0,
        confirmedCount: 0,
        disputedCount: 0,
        emailedCount: 0,
        failedEmailCount: 0,
      },
    },
  };
}

function renderSsr(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(key);
    else out.push(...collectLeafKeys(v, key));
  }
  return out.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    out.push(...collectLeafValues(v));
  }
  return out;
}

describe('HR Stage 30 S30-2 Flagship UX Craft (#9204)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.currentOrg = 'demo-org';
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.readConsoleImpl = null;
    testState.batchDecideImpl = null;
    testState.coworkerPrepareImpl = null;
    testState.coworkerFlagImpl = null;
    testState.coworkerExplainImpl = null;
    for (const item of currentToasts()) dismissToast(item.id);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
    for (const item of currentToasts()) dismissToast(item.id);
    vi.useRealTimers();
  });

  it('computes optimistic console decisions cleanly and decrements pending/clean KPIs and dept counts', () => {
    const initial = sampleConsoleData();
    const afterSingle = applyOptimisticTeamConsoleDecision(
      initial,
      new Set([`leave_request:${LEAVE_CLEAN_ID}`]),
    );
    expect(afterSingle.pendingQueue.map((q) => q.id)).toEqual([OT_EXCEED_ID, CORR_CLEAN_ID]);
    expect(afterSingle.kpis.pendingCount).toBe(2);
    expect(afterSingle.kpis.cleanBatchEligibleCount).toBe(1);
    expect(afterSingle.departments.find((d) => d.id === DEPT_A)?.pendingCount).toBe(1);
    expect(afterSingle.departments.find((d) => d.id === DEPT_B)?.pendingCount).toBe(1);
  });

  it('performs optimistic L1 approve with instant KPI decrement + success toast, and rolls back with error toast on RPC failure', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let consoleData = sampleConsoleData();
    testState.readConsoleImpl = async () => consoleData;

    let resolveApprove!: (res: HrApprovalsBatchDecideResult) => void;
    let rejectNext!: (err: Error) => void;
    let callIdx = 0;

    testState.batchDecideImpl = async (payload) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<HrApprovalsBatchDecideResult>((resolve) => {
          resolveApprove = (res) => {
            const ids = new Set(payload.items.map((i) => i.id));
            consoleData = sampleConsoleData({
              pendingQueue: consoleData.pendingQueue.filter((q) => !ids.has(q.id)),
            });
            resolve(res);
          };
        });
      }
      return new Promise<HrApprovalsBatchDecideResult>((_resolve, reject) => {
        rejectNext = reject;
      });
    };

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrTeamManagerConsolePanel />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`) !== null,
      'initial console rendered',
    );

    // 1. Trigger single approve: row & KPIs must update optimistically BEFORE network resolves.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-team-manager-console-approve-${LEAVE_CLEAN_ID}"]`)!);
    });

    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-kpi-pending"]')!.textContent,
    ).toContain('2');
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-kpi-clean"]')!.textContent,
    ).toContain('1');

    // Resolve approve RPC -> success toast fires cleanly.
    await act(async () => {
      resolveApprove({
        decision: 'approve',
        processedCount: 1,
        results: [{ kind: 'leave_request', id: LEAVE_CLEAN_ID, status: 'pending_final', viaDelegation: false }],
      });
    });

    await waitUntil(() => testState.toastSpy.mock.calls.length >= 1, 'success toast called');
    expect(testState.toastSpy).toHaveBeenCalledWith(
      expect.stringContaining('1'),
      'success',
    );

    // 2. Trigger single reject with note, verify optimistic removal, then fail RPC -> snapshot + note restore + error toast.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-team-manager-console-reject-${OT_EXCEED_ID}"]`)!);
    });
    await act(async () => {
      setInputValue(
        container.querySelector(`[data-testid="hr-team-manager-console-reject-reason-${OT_EXCEED_ID}"]`)!,
        'Vượt trần OT năm',
      );
    });
    await act(async () => {
      clickNode(
        container.querySelector(`[data-testid="hr-team-manager-console-reject-confirm-${OT_EXCEED_ID}"]`)!,
      );
    });

    // Removed optimistically while pending.
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${OT_EXCEED_ID}"]`),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-kpi-pending"]')!.textContent,
    ).toContain('1');

    await act(async () => {
      rejectNext(new Error('Lỗi đồng bộ máy chủ'));
    });

    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-decision-error"]') !== null,
      'rollback error rendered',
    );

    // Row, pending KPI, reject box & typed note restored seamlessly + error toast raised.
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${OT_EXCEED_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-kpi-pending"]')!.textContent,
    ).toContain('2');
    expect(
      (container.querySelector(`[data-testid="hr-team-manager-console-reject-reason-${OT_EXCEED_ID}"]`) as FakeDomNode).value,
    ).toBe('Vượt trần OT năm');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('Lỗi đồng bộ máy chủ'),
      'error',
    );
  });

  it('never writes stale org A rollback into org B cache if user switches orgs while mutation is pending', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    testState.currentOrg = 'org-a';
    const orgAData = sampleConsoleData();
    const orgBData = sampleConsoleData({
      pendingQueue: [
        {
          ...makeQueue()[0]!,
          id: CORR_CLEAN_ID,
          employeeName: 'Nhân sự Org B',
        },
      ],
    });
    let readCalls = 0;
    testState.readConsoleImpl = async () => {
      readCalls += 1;
      return testState.currentOrg === 'org-b' ? orgBData : orgAData;
    };

    let rejectOrgARequest!: (err: Error) => void;
    testState.batchDecideImpl = async () =>
      new Promise<HrApprovalsBatchDecideResult>((_resolve, reject) => {
        rejectOrgARequest = reject;
      });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrTeamManagerConsolePanel key="org-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`) !== null,
      'org A console rendered',
    );

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-team-manager-console-approve-${LEAVE_CLEAN_ID}"]`)!);
    });

    // Simulate enterOrg('org-b'): clear shared cache, switch active org to org-b, & mount org-b panel.
    const consoleKey = ['hr', 'team', 'managerConsole', 'read', {}];
    testState.currentOrg = 'org-b';
    testState.queryClient.clear();
    testState.queryClient.setQueryData(consoleKey, orgBData);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrTeamManagerConsolePanel key="org-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const readsBeforeError = readCalls;
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOrgARequest(new Error('Org A request failed after switch'));
    });

    // Org B's cached console & rendered UI must NEVER be overwritten or invalidated by Org A's rollback.
    expect(testState.queryClient.getQueryData<HrTeamManagerConsoleResult>(consoleKey)).toEqual(orgBData);
    expect(container.textContent).toContain('Nhân sự Org B');
    expect(container.textContent).not.toContain('Lê Văn An');
    expect(testState.toastSpy).not.toHaveBeenCalled();
    expect(readCalls).toBe(readsBeforeError);
  });

  it('renders shape-matched loading skeletons (CLS=0) and isolates manager skeleton strictly to managers', () => {
    // 1. /hr/my profile pending -> shape-matched HrMyOverviewSkeleton
    const myPendingHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(myPendingHtml).toContain('data-testid="hr-my-loading-skeleton"');
    expect(myPendingHtml).toContain('aria-busy="true"');
    expect(myPendingHtml).not.toContain('role="status"');

    // 2. Non-manager (managesDepartmentCount=0) with console pending -> ZERO manager skeleton
    const plainProfile: HrSelfProfile = {
      linked: true,
      employeeId: EMP_1,
      displayName: 'Nguyễn Văn A',
      legalEntityId: LE_ID,
      legalEntityName: 'Công ty Ludy',
      departmentId: DEPT_A,
      departmentName: 'Kinh doanh',
      departmentManagerName: 'Quản lý',
      jobTitle: 'Nhân viên',
      status: 'active',
      hireDate: '2025-01-10',
      endedOn: null,
      managesDepartmentCount: 0,
      managedDepartments: [],
    };
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], plainProfile);
    const nonManagerHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(nonManagerHtml).not.toContain('data-testid="hr-team-manager-console-skeleton"');
    expect(nonManagerHtml).not.toContain('data-testid="hr-team-manager-console-panel"');
    // Visible Bento sections + Action Hero all present without hidden disclosures
    expect(nonManagerHtml).toContain('data-testid="hr-my-action-hero"');
    expect(nonManagerHtml).toContain('data-testid="hr-my-workspace-bento"');
    expect(nonManagerHtml).toContain('data-testid="hr-my-recognition-discipline"');
    expect(nonManagerHtml).toContain('data-testid="hr-self-appraisal-card"');
    expect(nonManagerHtml).toContain('[content-visibility:auto]');

    // 3. Manager (managesDepartmentCount=1) with console pending -> reserved shape-matched manager skeleton
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], {
      ...plainProfile,
      managesDepartmentCount: 1,
      managedDepartments: [{ id: DEPT_A, legalEntityId: LE_ID, name: 'Kinh doanh', code: 'KD' }],
    });
    const managerPendingHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(managerPendingHtml).toContain('data-testid="hr-team-manager-console-skeleton"');
    expect(managerPendingHtml).toContain('aria-busy="true"');

    // 4. Hub skeletons + /hr/payroll runs list skeleton
    const selfHubLoading = renderSsr(
      <HrSelfServiceHubPanel linked onJumpToSection={() => undefined} />,
      'vi',
    );
    expect(selfHubLoading).toContain('data-testid="hr-self-hub-skeleton"');

    const closeHubLoading = renderSsr(<HrPayrollCloseHubPanel orgSlug="demo-org" />, 'vi');
    expect(closeHubLoading).toContain('data-testid="hr-payroll-close-hub-skeleton"');

    const payrollLoading = renderSsr(<HrPayrollContent orgSlug="demo-org" />, 'vi');
    expect(payrollLoading).toContain('data-testid="hr-payroll-runs-skeleton"');
    expect(payrollLoading).toContain('data-slot="tabs"');
    expect(payrollLoading).toContain('data-variant="line"');
    expect(payrollLoading).toContain('data-testid="hr-payroll-tab-payroll"');
    expect(payrollLoading).toContain('data-testid="hr-payroll-tab-contractors"');
  });

  it('uses SegmentedControl readiness filter, scroll-edge fade mask coverage strip, unified variance table, active-gate ring, and arrival highlight cue', async () => {
    const body = domHarness.installScopedDom();
    const consoleHtml = renderSsr(<HrTeamManagerConsolePanel dataOverride={sampleConsoleData()} />, 'vi');
    expect(consoleHtml).toContain('role="radiogroup"');
    expect(consoleHtml).toContain('role="radio"');
    expect(consoleHtml).toContain('data-testid="hr-team-manager-console-readiness-segmented"');
    expect(consoleHtml).not.toContain('scroll-fade-x');
    expect(consoleHtml).toContain('snap-x snap-proximity');
    expect(consoleHtml).toContain('scroll-px-4');
    expect(consoleHtml).toContain('snap-start');
    expect(consoleHtml).toContain('motion-safe:active:scale-[0.98]');
    expect(
      computeCoverageScrollFade({ scrollLeft: 0, scrollWidth: 600, clientWidth: 600 }),
    ).toEqual({ start: false, end: false });
    expect(
      computeCoverageScrollFade({ scrollLeft: 0, scrollWidth: 1200, clientWidth: 600 }),
    ).toEqual({ start: false, end: true });
    expect(
      computeCoverageScrollFade({ scrollLeft: 120, scrollWidth: 1200, clientWidth: 600 }),
    ).toEqual({ start: true, end: true });
    expect(
      buildCoverageScrollMask({ start: true, end: true })?.maskImage,
    ).toContain('var(--foreground)');

    // Unified variance table renders each row once on toggle (no duplicated desktop/mobile ul)
    const hubContainer = new FakeDomNode(1, 'div');
    body.appendChild(hubContainer);
    const root = createRoot(hubContainer as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrSelfServiceHubPanel
              linked
              onJumpToSection={() => undefined}
              dataOverride={sampleSelfHubData()}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(hubContainer.querySelector('[data-testid="hr-self-hub-variance-toggle"]')!);
    });
    expect(
      hubContainer.querySelectorAll('[data-testid="hr-self-hub-variance-row-net"]'),
    ).toHaveLength(1);
    expect(
      hubContainer.querySelector('[data-testid="hr-self-hub-readiness-bar"]')?.childNodes[0]
        ?.className,
    ).toContain('transition-[width]');

    // Verify team manager KPI tiles keep E2E kpiValue() <p>.nth(1) structure + full-card button overlay
    expect(consoleHtml).toContain('border-l-4 border-l-destructive');
    expect(consoleHtml).toContain('aria-labelledby="');

    // Close hub active-gate highlight + smooth progress transition
    const closeData = sampleCloseHubData();
    expect(resolveActiveCloseGateId(closeData.steps, null)).toBe('gl_reconcile');
    expect(resolveActiveCloseGateId(closeData.steps, 'payslip_delivery')).toBe('payslip_delivery');

    const closeHtml = renderSsr(
      <HrPayrollCloseHubPanel orgSlug="demo-org" dataOverride={closeData} />,
      'vi',
    );
    expect(closeHtml).toContain('transition-[width] duration-300 ease-out');
    const activeStepTag = closeHtml.match(
      /<li\b[^>]*data-testid="hr-payroll-close-hub-step-gl_reconcile"[^>]*>/,
    )?.[0];
    expect(activeStepTag).toBeDefined();
    expect(activeStepTag).toContain('data-active-gate="true"');
    expect(activeStepTag).toContain('ring-2 ring-primary/40');
    expect(closeHtml.match(/data-active-gate="true"/g)).toHaveLength(1);

    // Scroll arrival highlight applies finite 1200ms cue, preserves focus, & cleans up
    vi.useFakeTimers();
    const targetNode = new FakeDomNode(1, 'section');
    const scrollSpy = vi.fn();
    const focusSpy = vi.fn();
    (
      targetNode as unknown as {
        scrollIntoView: (opts?: unknown) => void;
        focus: (opts?: unknown) => void;
      }
    ).scrollIntoView = scrollSpy;
    (
      targetNode as unknown as {
        focus: (opts?: unknown) => void;
      }
    ).focus = focusSpy;
    scrollAndHighlightTarget(targetNode as unknown as HTMLElement, { focus: true });
    expect(scrollSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(targetNode.getAttribute('data-arrival-highlight')).toBe('true');
    expect(targetNode.classList.contains('ring-2')).toBe(true);
    vi.advanceTimersByTime(1250);
    expect(targetNode.getAttribute('data-arrival-highlight')).toBeNull();
    expect(targetNode.classList.contains('ring-2')).toBe(false);
  });

  it('uses Button loading state on ExplainPayslip and MonthCoworker while mutations are pending', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const draftSheet: HrRunSheet = {
      run: {
        id: RUN_ID,
        legalEntityId: LE_ID,
        employerName: 'Công ty TNHH Ludy',
        month: '2026-11',
        status: 'draft',
        workingDays: '26',
        approvedAt: null,
      },
      lines: [
        {
          id: LINE_ID,
          employeeId: EMP_1,
          employeeName: 'Lê Văn An',
          kind: 'pay',
          status: 'calculated',
          refusal: null,
          inputs: {},
          figures: {
            gross: '20000000',
            employeeInsurance: '2100000',
            employerInsurance: '4300000',
            unionFee: '400000',
            taxableIncome: '17900000',
            pit: '500000',
            net: '17400000',
            employerCost: '24700000',
          },
          breakdown: {
            pay: { baseWage: '20000000', allowances: [], overtime: [], nightWork: null, bonus: '0', unpaidReduction: '0' },
            insurance: { base: '20000000', funds: [] },
            tax: { mode: 'progressive' },
            deductions: { advance: '0', damage: '0', other: '0' },
          },
          checks: [],
          flags: [],
          note: null,
          adjustsMonth: null,
        },
      ],
      totals: {
        gross: '20000000',
        employeeInsurance: '2100000',
        employerInsurance: '4300000',
        unionFee: '400000',
        pit: '500000',
        taxableIncome: '17900000',
        net: '17400000',
        employerCost: '24700000',
      },
      rules: [],
      blocking: [],
      fingerprint: 'fp-draft',
      approvable: true,
      obstacles: [],
    };
    const samplePayslip: HrPayslip = {
      lineId: LINE_ID,
      runId: RUN_ID,
      month: '2026-11',
      status: 'draft',
      employerName: 'Công ty TNHH Ludy',
      employeeName: 'Lê Văn An',
      figures: draftSheet.totals,
      breakdown: draftSheet.lines[0]!.breakdown!,
      inputs: {},
    };

    testState.queryClient.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_ID }], draftSheet);
    testState.queryClient.setQueryData(['hr', 'payroll', 'lines', 'payslip', { lineId: LINE_ID }], samplePayslip);

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <Sheet runId={RUN_ID} approvedRuns={[]} onBack={() => undefined} orgSlug="demo-org" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const askBtn = container.querySelector('[data-testid="hr-coworker-ask"]')!;
    await act(async () => {
      clickNode(askBtn);
    });
    expect(askBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-line-open"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-payslip-open"]')!);
    });
    const explainBtn = container.querySelector('[data-testid="hr-explain"]')!;
    await act(async () => {
      clickNode(explainBtn);
    });
    expect(explainBtn.getAttribute('aria-busy')).toBe('true');
  });

  it('maintains VI/EN parity, zero em/en dashes, and coworker terminology on Stage 30 copy', () => {
    expect(collectLeafKeys(viMessages.hrMy.teamManagerConsole)).toEqual(
      collectLeafKeys(enMessages.hrMy.teamManagerConsole),
    );
    expect(collectLeafKeys(viMessages.hrPayroll.closeHub)).toEqual(
      collectLeafKeys(enMessages.hrPayroll.closeHub),
    );

    const leaves = [
      ...collectLeafValues(viMessages.hrMy.teamManagerConsole),
      ...collectLeafValues(enMessages.hrMy.teamManagerConsole),
      ...collectLeafValues(viMessages.hrPayroll.closeHub),
      ...collectLeafValues(enMessages.hrPayroll.closeHub),
    ];
    for (const s of leaves) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
      expect(s).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u);
    }
    expect(viMessages.hrMy.teamManagerConsole.batch.actionFailedToast.length).toBeLessThanOrEqual(140);
  });
});
