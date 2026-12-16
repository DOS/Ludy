// SPDX-License-Identifier: AGPL-3.0-only
// Stage 31 S31-2 UI/UX craft tests for /hr/attendance and embedded panels (#9372):
// Tabs variant="line" + PageCanvas + exact tabpanel IDs, hr-shifts-grid stickyFirstCol/keyboard/scroll fade,
// row-scoped Button loading states, optimistic approvals + cross-org rollback + toast(),
// 4-stat StatStrip, shape-matched skeletons, layout/paint containment, contrast/i18n/coworker invariants.
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamMonth,
  vietnamToday,
  type HrApprovalDelegationListResult,
  type HrApprovalsBatchDecide,
  type HrApprovalsBatchDecideResult,
  type HrApprovalsInboxResult,
  type HrAttendanceCorrectionActionResult,
  type HrAttendanceCorrectionView,
  type HrAttendanceExceptionDecide,
  type HrAttendanceListResult,
  type HrShiftRosterResult,
  type HrShiftSwapView,
  type HrTimesheetPeriodGetResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  currentOrg: 'demo-org' as string | null,
  approvalsInboxImpl: null as null | (() => Promise<HrApprovalsInboxResult>),
  delegationsListImpl: null as null | (() => Promise<HrApprovalDelegationListResult>),
  batchDecideImpl: null as null | ((input: HrApprovalsBatchDecide) => Promise<HrApprovalsBatchDecideResult>),
  revokeDelegationImpl: null as null | ((delegationId: string) => Promise<unknown>),
  correctionsListImpl: null as null | (() => Promise<HrAttendanceCorrectionView[]>),
  corrApproveL1Impl: null as null | ((vars: { requestId: string; note?: string }) => Promise<HrAttendanceCorrectionActionResult>),
  corrApproveFinalImpl: null as null | ((vars: { requestId: string; note?: string }) => Promise<HrAttendanceCorrectionActionResult>),
  corrRejectImpl: null as null | ((vars: { requestId: string; note?: string }) => Promise<HrAttendanceCorrectionActionResult>),
  attendanceListImpl: null as null | (() => Promise<HrAttendanceListResult>),
  decideExceptionImpl: null as null | ((vars: HrAttendanceExceptionDecide) => Promise<unknown>),
  rosterGetImpl: null as null | (() => Promise<HrShiftRosterResult>),
  swapsListImpl: null as null | (() => Promise<{ swaps: HrShiftSwapView[] }>),
  swapApproveImpl: null as null | ((vars: { swapId: string; decisionNote?: string | null }) => Promise<HrShiftSwapView>),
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

vi.mock('../src/lib/http-fetch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/http-fetch.ts')>();
  return {
    ...actual,
    getCurrentOrg: () => testState.currentOrg,
  };
});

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
            const queryKey = [...path, opts?.input ?? {}];
            if (joined === 'hr.approvals.inbox') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.approvalsInboxImpl) return testState.approvalsInboxImpl();
                  return new Promise<HrApprovalsInboxResult>(() => undefined);
                },
              };
            }
            if (joined === 'hr.approvals.delegation.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.delegationsListImpl) return testState.delegationsListImpl();
                  return { todayVn: '2026-12-16', items: [], memberOptions: [] };
                },
              };
            }
            if (joined === 'hr.attendance.corrections.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.correctionsListImpl) return testState.correctionsListImpl();
                  return [];
                },
              };
            }
            if (joined === 'hr.attendance.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.attendanceListImpl) return testState.attendanceListImpl();
                  return new Promise<HrAttendanceListResult>(() => undefined);
                },
              };
            }
            if (joined === 'hr.shifts.roster.get') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.rosterGetImpl) return testState.rosterGetImpl();
                  return new Promise<HrShiftRosterResult>(() => undefined);
                },
              };
            }
            if (joined === 'hr.shifts.swaps.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.swapsListImpl) return testState.swapsListImpl();
                  return { swaps: [] };
                },
              };
            }
            if (joined === 'hr.shifts.openSlots.list') {
              return { queryKey, queryFn: async () => ({ slots: [] }) };
            }
            if (joined === 'hr.shifts.openClaims.list') {
              return { queryKey, queryFn: async () => ({ claims: [] }) };
            }
            if (joined === 'hr.departments.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'me.get') {
              return {
                queryKey,
                queryFn: async () => ({ orgs: [{ slug: 'demo-org', role: 'admin' }] }),
              };
            }
            if (joined === 'legalEntities.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'hr.payroll.employees.list' || joined === 'hr.payroll.runs.list') {
              return { queryKey, queryFn: async () => [] };
            }
            if (joined === 'hr.attendance.holidays.list') {
              return { queryKey, queryFn: async () => ({ year: 2026, legalEntityId: LE_ID, overrides: [], holidays: [] }) };
            }
            if (joined === 'hr.overtimeRequests.settings.get') {
              return { queryKey, queryFn: async () => ({ requireL1: false, annualCapHours: 200 }) };
            }
            if (joined === 'hr.overtimeRequests.ytdSummary') {
              return {
                queryKey,
                queryFn: async () => ({
                  year: '2026',
                  legalEntityId: LE_ID,
                  annualCapHours: 200,
                  nearCapThresholdHours: 160,
                  nearCapCount: 0,
                  exceededCount: 0,
                  employees: [],
                }),
              };
            }
            if (joined === 'hr.attendance.compOff.list') {
              return {
                queryKey,
                queryFn: async () => ({ legalEntityId: LE_ID, balances: [], entries: [] }),
              };
            }
            // Leave hr.chat.channels pending so loading skeletons stay deterministic in SSR tests.
            return {
              queryKey,
              queryFn: () => new Promise(() => undefined),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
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
            if (!testState.batchDecideImpl) throw new Error('batchDecideImpl not configured');
            return testState.batchDecideImpl(input);
          },
          delegation: {
            revoke: async ({ delegationId }: { delegationId: string }) => {
              if (!testState.revokeDelegationImpl) throw new Error('revokeDelegationImpl not configured');
              return testState.revokeDelegationImpl(delegationId);
            },
          },
        },
        attendance: {
          decideException: async (vars: HrAttendanceExceptionDecide) => {
            if (!testState.decideExceptionImpl) throw new Error('decideExceptionImpl not configured');
            return testState.decideExceptionImpl(vars);
          },
          corrections: {
            approveL1: async (vars: { requestId: string; note?: string }) => {
              if (!testState.corrApproveL1Impl) throw new Error('corrApproveL1Impl not configured');
              return testState.corrApproveL1Impl(vars);
            },
            approveFinal: async (vars: { requestId: string; note?: string }) => {
              if (!testState.corrApproveFinalImpl) throw new Error('corrApproveFinalImpl not configured');
              return testState.corrApproveFinalImpl(vars);
            },
            reject: async (vars: { requestId: string; note?: string }) => {
              if (!testState.corrRejectImpl) throw new Error('corrRejectImpl not configured');
              return testState.corrRejectImpl(vars);
            },
          },
        },
        shifts: {
          swaps: {
            approve: async (vars: { swapId: string; decisionNote?: string | null }) => {
              if (!testState.swapApproveImpl) throw new Error('swapApproveImpl not configured');
              return testState.swapApproveImpl(vars);
            },
          },
        },
      },
    },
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
  HrAttendancePage,
  applyOptimisticExceptionDecision,
} = await import('../src/routes/hr-attendance.tsx');
const {
  HrApprovalHubPanel,
  applyOptimisticApprovalHubDecision,
} = await import('../src/components/hr-approval-hub-panel.tsx');
const {
  HrAttendanceCorrectionsQueuePanel,
  applyOptimisticCorrectionDecision,
} = await import('../src/components/hr-stage9a-attendance-panels.tsx');
const {
  HrShiftsPanel,
  addDaysLocal,
  buildRosterScrollMask,
  computeRosterScrollFade,
  formatMinuteClock,
  mondayOfWeekLocal,
} = await import('../src/components/hr-shifts-panel.tsx');
const { HrTimesheetFreezePanel } = await import('../src/components/hr-timesheet-freeze-panel.tsx');
const { HrChatSettingsPanel } = await import('../src/components/hr-chat-settings-panel.tsx');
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

const LE_ID = '00000000-0000-7000-8000-000000009371';
const EMP_1 = '00000000-0000-7000-8000-000000009372';
const EMP_2 = '00000000-0000-7000-8000-000000009373';
const LEAVE_CLEAN_ID = '00000000-0000-7000-8000-000000009374';
const MFA_BANK_ID = '00000000-0000-7000-8000-000000009375';
const DEL_1_ID = '00000000-0000-7000-8000-000000009376';
const DEL_2_ID = '00000000-0000-7000-8000-000000009377';
const CORR_1_ID = '00000000-0000-7000-8000-000000009378';
const CORR_2_ID = '00000000-0000-7000-8000-000000009379';
const LOG_EXC_ID = '00000000-0000-7000-8000-000000009380';
const SWAP_1_ID = '00000000-0000-7000-8000-000000009381';
const SWAP_2_ID = '00000000-0000-7000-8000-000000009382';
const TPL_ID = '00000000-0000-7000-8000-000000009383';

function makeInboxData(): HrApprovalsInboxResult {
  return {
    todayVn: '2026-12-16',
    callerRole: 'admin',
    items: [
      {
        kind: 'leave_request',
        id: LEAVE_CLEAN_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_1,
        employeeName: 'Trần Minh Anh',
        departmentId: null,
        departmentName: 'Vận hành',
        status: 'pending_l1',
        approvalStage: 'l1',
        canCallerApprove: true,
        viaDelegation: true,
        delegatorUserId: '00000000-0000-7000-8000-000000009301',
        delegatorName: 'Phạm Hoàng',
        isBatchEligible: true,
        attentionFlags: [],
        subKind: 'annual_leave',
        summary: 'Nghỉ phép năm 1 ngày',
        workDate: '2026-12-20',
        createdAt: '2026-12-16T02:00:00.000Z',
      },
      {
        kind: 'profile_change',
        id: MFA_BANK_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_2,
        employeeName: 'Nguyễn Quốc Bảo',
        departmentId: null,
        departmentName: 'Kỹ thuật',
        status: 'pending',
        approvalStage: 'single',
        canCallerApprove: false,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
        isBatchEligible: false,
        attentionFlags: ['mfa_bank_excluded'],
        subKind: 'bank_account',
        summary: 'Đổi tài khoản nhận lương',
        workDate: null,
        createdAt: '2026-12-16T01:00:00.000Z',
      },
    ],
    counts: {
      total: 2,
      batchEligible: 1,
      needsReview: 1,
      mfaExcluded: 1,
      delegated: 1,
    },
    activeDelegationsAsDelegate: [],
  };
}

function makeDelegationsData(): HrApprovalDelegationListResult {
  return {
    todayVn: '2026-12-16',
    items: [
      {
        id: DEL_1_ID,
        legalEntityId: LE_ID,
        delegatorUserId: '00000000-0000-7000-8000-000000009301',
        delegatorName: 'Phạm Hoàng',
        delegateUserId: '00000000-0000-7000-8000-000000009302',
        delegateName: 'Lê Thu Hà',
        startsOn: '2026-12-15',
        endsOn: '2026-12-20',
        scope: 'hr_operational',
        note: 'Công tác',
        status: 'active',
        isActiveToday: true,
        revokedBy: null,
        revokedAt: null,
        createdAt: '2026-12-15T00:00:00.000Z',
      },
      {
        id: DEL_2_ID,
        legalEntityId: LE_ID,
        delegatorUserId: '00000000-0000-7000-8000-000000009303',
        delegatorName: 'Vũ Nam',
        delegateUserId: '00000000-0000-7000-8000-000000009302',
        delegateName: 'Lê Thu Hà',
        startsOn: '2026-12-18',
        endsOn: '2026-12-22',
        scope: 'hr_operational',
        note: null,
        status: 'active',
        isActiveToday: false,
        revokedBy: null,
        revokedAt: null,
        createdAt: '2026-12-15T01:00:00.000Z',
      },
    ],
    memberOptions: [
      { userId: '00000000-0000-7000-8000-000000009302', displayName: 'Lê Thu Hà', role: 'admin' },
    ],
  };
}

function makeCorrectionRows(): HrAttendanceCorrectionView[] {
  return [
    {
      id: CORR_1_ID,
      legalEntityId: LE_ID,
      employeeId: EMP_1,
      employeeName: 'Trần Minh Anh',
      departmentId: null,
      departmentName: 'Vận hành',
      attendanceLogId: null,
      kind: 'missing_checkout',
      attendanceDate: '2026-12-15',
      requestedCheckIn: '2026-12-15T01:30:00.000Z',
      requestedCheckOut: '2026-12-15T10:30:00.000Z',
      reason: 'Quên chấm công ra cuối ca',
      status: 'pending_l1',
      l1ApproverUserId: null,
      l1ActedAt: null,
      finalActedBy: null,
      finalActedAt: null,
      decisionNote: null,
      matchesApprovedShift: true,
      matchesApprovedTrip: false,
      cleanMatch: true,
      createdAt: '2026-12-15T11:00:00.000Z',
      updatedAt: '2026-12-15T11:00:00.000Z',
    },
    {
      id: CORR_2_ID,
      legalEntityId: LE_ID,
      employeeId: EMP_2,
      employeeName: 'Nguyễn Quốc Bảo',
      departmentId: null,
      departmentName: 'Kỹ thuật',
      attendanceLogId: null,
      kind: 'time_adjustment',
      attendanceDate: '2026-12-14',
      requestedCheckIn: '2026-12-14T01:00:00.000Z',
      requestedCheckOut: '2026-12-14T10:00:00.000Z',
      reason: 'Họp sớm với đối tác',
      status: 'pending_final',
      l1ApproverUserId: '00000000-0000-7000-8000-000000009301',
      l1ActedAt: '2026-12-15T08:00:00.000Z',
      finalActedBy: null,
      finalActedAt: null,
      decisionNote: null,
      matchesApprovedShift: false,
      matchesApprovedTrip: false,
      cleanMatch: false,
      createdAt: '2026-12-14T11:00:00.000Z',
      updatedAt: '2026-12-15T08:00:00.000Z',
    },
  ];
}

function makeAttendanceList(month: string): HrAttendanceListResult {
  return {
    month,
    today: `${month}-16`,
    legalEntityId: LE_ID,
    logs: [
      {
        id: LOG_EXC_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_1,
        employeeName: 'Trần Minh Anh',
        payBasis: 'monthly',
        workDate: `${month}-16`,
        checkedInAt: `${month}-16T01:30:00.000Z`,
        checkedOutAt: `${month}-16T10:30:00.000Z`,
        checkInMethod: 'web',
        workedMinutes: 540,
        status: 'present',
        note: 'Gặp khách hàng ngoài văn phòng',
        anomalies: ['out_of_zone'],
        geofenceStatus: 'out_of_zone',
        geofenceDistanceMeters: 420,
        exceptionStatus: 'pending',
        updatedAt: `${month}-16T10:30:00.000Z`,
      },
    ],
    anomalies: [
      {
        logId: LOG_EXC_ID,
        employeeId: EMP_1,
        employeeName: 'Trần Minh Anh',
        workDate: `${month}-16`,
        kind: 'out_of_zone',
        workedMinutes: 540,
        status: 'present',
        distanceMeters: 420,
        exceptionStatus: 'pending',
      },
    ],
    qrConfig: { configured: false, activeConfigId: null, legalEntityId: LE_ID, rotatedAt: null },
    geofences: [],
  };
}

function makeShiftRoster(weekStart: string): HrShiftRosterResult {
  return {
    legalEntityId: LE_ID,
    weekStart,
    weekEnd: addDaysLocal(weekStart, 6),
    canManageOrgRoster: true,
    manageableDepartmentIds: [],
    templates: [
      {
        id: TPL_ID,
        legalEntityId: LE_ID,
        code: 'CA_HC',
        name: 'Ca hành chính',
        startMinute: 480,
        endMinute: 1020,
        breakMinutes: 60,
        graceLateMinutes: 15,
        graceEarlyMinutes: 15,
        crossesMidnight: false,
        durationMinutes: 480,
        archivedAt: null,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    employees: [
      { id: EMP_1, displayName: 'Trần Minh Anh', departmentId: null, departmentName: 'Vận hành' },
    ],
    assignments: [],
    draftCount: 0,
    publishedCount: 0,
    pendingSwapsCount: 2,
  };
}

function makeShiftSwaps(): { swaps: HrShiftSwapView[] } {
  return {
    swaps: [
      {
        id: SWAP_1_ID,
        legalEntityId: LE_ID,
        requesterEmployeeId: EMP_1,
        requesterName: 'Trần Minh Anh',
        targetEmployeeId: EMP_2,
        targetName: 'Nguyễn Quốc Bảo',
        requesterAssignmentId: '00000000-0000-7000-8000-000000009391',
        requesterShiftCode: 'CA_HC',
        requesterShiftName: 'Ca hành chính',
        targetAssignmentId: null,
        targetShiftCode: null,
        targetShiftName: null,
        departmentId: null,
        departmentName: null,
        workDate: '2026-12-18',
        reason: 'Đổi ca buổi sáng',
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: '2026-12-16T02:00:00.000Z',
        updatedAt: '2026-12-16T02:00:00.000Z',
      },
      {
        id: SWAP_2_ID,
        legalEntityId: LE_ID,
        requesterEmployeeId: EMP_2,
        requesterName: 'Nguyễn Quốc Bảo',
        targetEmployeeId: EMP_1,
        targetName: 'Trần Minh Anh',
        requesterAssignmentId: '00000000-0000-7000-8000-000000009392',
        requesterShiftCode: 'CA_HC',
        requesterShiftName: 'Ca hành chính',
        targetAssignmentId: null,
        targetShiftCode: null,
        targetShiftName: null,
        departmentId: null,
        departmentName: null,
        workDate: '2026-12-19',
        reason: 'Việc gia đình',
        status: 'pending',
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: '2026-12-16T03:00:00.000Z',
        updatedAt: '2026-12-16T03:00:00.000Z',
      },
    ],
  };
}

describe('HR Stage 31 S31-2 /hr/attendance Craft & Accessibility (#9372)', () => {
  const domHarness = createScopedDomHarness();
  const month = vietnamMonth(new Date());

  beforeEach(() => {
    setActiveLocale('vi');
    testState.currentOrg = 'demo-org';
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.approvalsInboxImpl = null;
    testState.delegationsListImpl = null;
    testState.batchDecideImpl = null;
    testState.revokeDelegationImpl = null;
    testState.correctionsListImpl = null;
    testState.corrApproveL1Impl = null;
    testState.corrApproveFinalImpl = null;
    testState.corrRejectImpl = null;
    testState.attendanceListImpl = null;
    testState.decideExceptionImpl = null;
    testState.rosterGetImpl = null;
    testState.swapsListImpl = null;
    testState.swapApproveImpl = null;
    for (const item of currentToasts()) dismissToast(item.id);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
    for (const item of currentToasts()) dismissToast(item.id);
  });

  it('computes pure optimistic updates, scroll fades, and preserves shift schedule helper exports', () => {
    const afterSingle = applyOptimisticApprovalHubDecision(
      makeInboxData(),
      new Set([`leave_request:${LEAVE_CLEAN_ID}`]),
    );
    expect(afterSingle.items.map((item) => item.id)).toEqual([MFA_BANK_ID]);
    expect(afterSingle.counts).toEqual({
      total: 1,
      batchEligible: 0,
      needsReview: 1,
      mfaExcluded: 1,
      delegated: 0,
    });

    const afterMfa = applyOptimisticApprovalHubDecision(
      makeInboxData(),
      new Set([`profile_change:${MFA_BANK_ID}`]),
    );
    expect(afterMfa.counts).toEqual({
      total: 1,
      batchEligible: 1,
      needsReview: 0,
      mfaExcluded: 0,
      delegated: 1,
    });

    const filteredOut = applyOptimisticCorrectionDecision(
      makeCorrectionRows(),
      CORR_1_ID,
      'pending_final',
      'pending_l1',
      'Khớp ca hành chính',
    );
    expect(filteredOut).toEqual([]);

    const keptUnfiltered = applyOptimisticCorrectionDecision(
      makeCorrectionRows(),
      CORR_1_ID,
      'pending_final',
      '',
      'Khớp ca hành chính',
    );
    expect(keptUnfiltered.find((r) => r.id === CORR_1_ID)?.status).toBe('pending_final');
    expect(keptUnfiltered.find((r) => r.id === CORR_1_ID)?.decisionNote).toBe('Khớp ca hành chính');

    const excUpdated = applyOptimisticExceptionDecision(
      makeAttendanceList(month),
      LOG_EXC_ID,
      'approved',
    );
    expect(excUpdated?.logs[0]?.exceptionStatus).toBe('approved');
    expect(excUpdated?.anomalies[0]?.exceptionStatus).toBe('approved');

    // Scroll edge fade calculations without animation-timeline
    expect(computeRosterScrollFade({ scrollLeft: 0, scrollWidth: 600, clientWidth: 600 })).toEqual({
      start: false,
      end: false,
    });
    expect(buildRosterScrollMask({ start: false, end: false })).toBeUndefined();
    expect(computeRosterScrollFade({ scrollLeft: 0, scrollWidth: 900, clientWidth: 600 })).toEqual({
      start: false,
      end: true,
    });
    expect(computeRosterScrollFade({ scrollLeft: 40, scrollWidth: 900, clientWidth: 600 })).toEqual({
      start: true,
      end: true,
    });
    expect(buildRosterScrollMask({ start: true, end: true })?.maskImage).toContain('transparent 0');

    // Preserved pure exports from hr-shifts-panel.tsx
    expect(mondayOfWeekLocal('2026-12-16')).toBe('2026-12-14');
    expect(addDaysLocal('2026-12-14', 6)).toBe('2026-12-20');
    expect(formatMinuteClock(510)).toBe('08:30');
  });

  it('renders <Tabs variant="line">, PageCanvas, 4-stat StatStrip, shape-matched skeletons, and containment across admin and L1 views', () => {
    // 1. meQ pending renders PageCanvas + HrAttendanceSkeleton (aria-busy, zero TableSkeleton)
    const pendingHtml = renderSsr(<HrAttendancePage />, 'vi');
    expect(pendingHtml).toContain('data-slot="page-canvas"');
    expect(pendingHtml).toContain('data-testid="hr-attendance-skeleton"');
    expect(pendingHtml).toContain('aria-busy="true"');
    expect(pendingHtml).not.toContain('role="status"');

    // 2. Non-manager L1 view renders inside <PageCanvas> with <Tabs variant="line">
    testState.queryClient.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'member' }] });
    testState.queryClient.setQueryData(['hr', 'approvals', 'inbox', { limit: 1 }], makeInboxData());
    const l1Timesheet: HrTimesheetPeriodGetResult = {
      legalEntityId: LE_ID,
      month,
      period: null,
      rows: [],
      counts: { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 },
    };
    testState.queryClient.setQueryData(['hr', 'timesheetPeriod', 'get', { month }], l1Timesheet);
    const l1Html = renderSsr(<HrAttendancePage />, 'vi');
    expect(l1Html).toContain('data-slot="page-canvas"');
    expect(l1Html).toContain('data-testid="hr-attendance-member-tabs"');
    expect(l1Html).toContain('data-variant="line"');
    expect(l1Html).toContain('id="hr-attendance-member-tab-approvals"');
    expect(l1Html).toContain('id="hr-attendance-member-tabpanel-approvals"');

    // 3. Admin view renders <Tabs variant="line">, StatStrip, layout/paint containment, and exact tabpanel IDs
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'demo-org', role: 'admin' }] });
    testState.queryClient.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Ludy Co', isDefault: true }]);
    testState.queryClient.setQueryData(['hr', 'attendance', 'list', { month, anomaliesOnly: false }], makeAttendanceList(month));
    testState.queryClient.setQueryData(
      ['hr', 'attendance', 'corrections', 'list', { month, legalEntityId: LE_ID, limit: 100 }],
      makeCorrectionRows(),
    );
    testState.queryClient.setQueryData(['hr', 'payroll', 'employees', 'list', {}], []);
    testState.queryClient.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], []);

    const adminVi = renderSsr(<HrAttendancePage />, 'vi');
    expect(adminVi).toContain('data-slot="tabs"');
    expect(adminVi).toContain('data-variant="line"');
    expect(adminVi).toContain('data-testid="hr-attendance-tabs"');
    expect(adminVi).toContain('data-testid="hr-attendance-stat-strip"');
    expect(adminVi).toContain('id="hr-attendance-tabpanel-attendance"');
    expect(adminVi).toContain('[contain:layout_style_paint]');
    expect(adminVi).not.toContain('ludy-cv-section');
    expect(adminVi).not.toContain('[content-visibility:auto]');
    expect(adminVi).not.toContain('role="status"');

    // Verify hr-attendance-tabpanel-approvals opens via URL ?tab=approvals
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevLocation = (globalThis as Record<string, unknown>).location;
    try {
      (globalThis as Record<string, unknown>).window = globalThis;
      (globalThis as Record<string, unknown>).location = { search: '?tab=approvals', hash: '', origin: 'https://ludy.test' };
      const approvalsHtml = renderSsr(<HrAttendancePage />, 'en');
      expect(approvalsHtml).toContain('id="hr-attendance-tabpanel-approvals"');
      expect(approvalsHtml).toContain('data-testid="hr-approval-hub-panel"');
      expect(approvalsHtml).toContain('data-testid="hr-hub-inbox-skeleton"');
      expect(approvalsHtml).toContain('data-testid="hr-chat-channels-skeleton"');

      (globalThis as Record<string, unknown>).location = { search: '?tab=shifts', hash: '', origin: 'https://ludy.test' };
      expect(renderSsr(<HrAttendancePage />, 'vi')).toContain('id="hr-attendance-tabpanel-shifts"');

      (globalThis as Record<string, unknown>).location = { search: '?tab=timesheet', hash: '', origin: 'https://ludy.test' };
      expect(renderSsr(<HrAttendancePage />, 'vi')).toContain('id="hr-attendance-tabpanel-timesheet"');
    } finally {
      if (hadWindow) (globalThis as Record<string, unknown>).window = prevWindow;
      else delete (globalThis as Record<string, unknown>).window;
      if (prevLocation !== undefined) (globalThis as Record<string, unknown>).location = prevLocation;
      else delete (globalThis as Record<string, unknown>).location;
    }

    // 4. Roster grid accessibility attributes (stickyFirstCol, tabIndex=0, role=group, localized aria-label)
    const weekStart = mondayOfWeekLocal(vietnamToday(new Date()));
    testState.queryClient.setQueryData(
      ['hr', 'shifts', 'roster', 'get', { legalEntityId: LE_ID, weekStart }],
      makeShiftRoster(weekStart),
    );
    const shiftsVi = renderSsr(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'vi');
    expect(shiftsVi).toContain('data-testid="hr-shifts-grid"');
    expect(shiftsVi).toContain('data-sticky-first-col=""');
    expect(shiftsVi).toContain('role="group"');
    expect(shiftsVi).toContain('tabindex="0"');
    expect(shiftsVi).toContain(`aria-label="${viMessages.hrAttendance.shifts.rosterGridAria}"`);
    expect(shiftsVi).not.toContain('scroll-fade-x');

    const shiftsEn = renderSsr(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'en');
    expect(shiftsEn).toContain(`aria-label="${enMessages.hrAttendance.shifts.rosterGridAria}"`);

    // 5. Loading skeletons use shape-matched Skeleton (aria-busy="true", never role="status")
    testState.queryClient.clear();
    const shiftsLoading = renderSsr(<HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />, 'vi');
    expect(shiftsLoading).toContain('data-testid="hr-shifts-loading-skeleton"');
    expect(shiftsLoading).toContain('aria-busy="true"');
    expect(shiftsLoading).not.toContain('role="status"');

    const timesheetLoading = renderSsr(
      <HrTimesheetFreezePanel legalEntityId={LE_ID} month={month} isAdmin={true} onMonthChange={() => undefined} />,
      'vi',
    );
    expect(timesheetLoading).toContain('data-testid="hr-timesheet-table-skeleton"');
    expect(timesheetLoading).toContain('aria-busy="true"');

    const chatLoading = renderSsr(<HrChatSettingsPanel canManage={true} />, 'vi');
    expect(chatLoading).toContain('data-testid="hr-chat-channels-skeleton"');
    expect(chatLoading).toContain('aria-busy="true"');
  });

  it('optimistically decides HrApprovalHubPanel items with toast, row-scoped loading on delegation revoke, rollback, and cross-org guard', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    testState.approvalsInboxImpl = async () => makeInboxData();
    testState.delegationsListImpl = async () => makeDelegationsData();

    let resolveApprove!: (res: HrApprovalsBatchDecideResult) => void;
    let rejectNextBatch!: (err: Error) => void;
    let batchCall = 0;
    testState.batchDecideImpl = async () => {
      batchCall += 1;
      if (batchCall === 1) {
        return new Promise<HrApprovalsBatchDecideResult>((resolve) => {
          resolveApprove = resolve;
        });
      }
      return new Promise<HrApprovalsBatchDecideResult>((_resolve, reject) => {
        rejectNextBatch = reject;
      });
    };

    let resolveRevoke!: (val: unknown) => void;
    testState.revokeDelegationImpl = async () =>
      new Promise((resolve) => {
        resolveRevoke = resolve;
      });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrApprovalHubPanel legalEntityId={LE_ID} canManage={true} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="hr-hub-approve-${LEAVE_CLEAN_ID}"]`) !== null,
      'approval hub rendered',
    );

    // Row-scoped loading on delegation revoke: only DEL_1 button gets aria-busy="true"
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-del-revoke-${DEL_1_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-del-revoke-${DEL_1_ID}"]`)!.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector(`[data-testid="hr-del-revoke-${DEL_2_ID}"]`)!.getAttribute('aria-busy')).toBeNull();
    expect(container.querySelector(`[data-testid="hr-del-revoke-${DEL_2_ID}"]`)!.disabled).toBe(true);

    await act(async () => {
      resolveRevoke({});
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 1, 'delegation revoke toast fired');
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrAttendance.approvalHub.toastDelegationRevoked, 'success');

    // Optimistic single approve removes clean row immediately before settle
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-hub-approve-${LEAVE_CLEAN_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-hub-row-leave_request-${LEAVE_CLEAN_ID}"]`)).toBeNull();

    // Update inbox query mock so settle sees removed row, then resolve approve
    testState.approvalsInboxImpl = async () =>
      applyOptimisticApprovalHubDecision(makeInboxData(), new Set([`leave_request:${LEAVE_CLEAN_ID}`]));
    await act(async () => {
      resolveApprove({
        decision: 'approve',
        processedCount: 1,
        results: [{ kind: 'leave_request', id: LEAVE_CLEAN_ID, status: 'approved', viaDelegation: true }],
      });
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 2, 'batch approve toast fired');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(expect.stringContaining('1'), 'success');

    // Cross-org switch during pending batch reject suppresses org-a error toast and rollback into org-b
    testState.approvalsInboxImpl = async () => makeInboxData();
    await act(async () => {
      await testState.queryClient.invalidateQueries({ queryKey: ['hr', 'approvals', 'inbox'] });
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-hub-reject-${LEAVE_CLEAN_ID}"]`) !== null,
      'row reloaded before cross-org test',
    );
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-hub-reject-${LEAVE_CLEAN_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-hub-row-leave_request-${LEAVE_CLEAN_ID}"]`)).toBeNull();

    // Switch org before server rejects
    testState.currentOrg = 'org-b';
    const toastCountBefore = testState.toastSpy.mock.calls.length;
    await act(async () => {
      rejectNextBatch(new Error('Org A stale rejection'));
    });
    expect(testState.toastSpy.mock.calls.length).toBe(toastCountBefore);
  });

  it('optimistically decides HrAttendanceCorrectionsQueuePanel rows, rolls back note & row on error, and fires toasts', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let corrRows = makeCorrectionRows();
    testState.correctionsListImpl = async () => corrRows;

    let rejectCorr!: (err: Error) => void;
    testState.corrApproveL1Impl = async () =>
      new Promise<HrAttendanceCorrectionActionResult>((_resolve, reject) => {
        rejectCorr = reject;
      });

    let resolveFinal!: (res: HrAttendanceCorrectionActionResult) => void;
    testState.corrApproveFinalImpl = async ({ requestId }) =>
      new Promise<HrAttendanceCorrectionActionResult>((resolve) => {
        corrRows = corrRows.filter((r) => r.id !== requestId);
        resolveFinal = resolve;
      });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrAttendanceCorrectionsQueuePanel
              month={month}
              legalEntityId={LE_ID}
              onChanged={async () => undefined}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="hr-attendance-corr-note-${CORR_1_ID}"]`) !== null,
      'corrections queue rendered',
    );

    // Type note on CORR_1 and submit L1 approve -> status optimistically transitions to pending_final & note clears
    await act(async () => {
      setInputValue(
        container.querySelector(`[data-testid="hr-attendance-corr-note-${CORR_1_ID}"]`)!,
        'Ghi chú duyệt cấp 1',
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-attendance-corr-approve-l1"]')!);
    });
    expect(container.querySelector('[data-testid="hr-attendance-corr-approve-l1"]')).toBeNull();

    // Server error rolls back row + typed note + raises error toast
    await act(async () => {
      rejectCorr(new Error('Không thể lưu giải trình'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-attendance-corr-approve-l1"]') !== null,
      'correction rolled back',
    );
    expect(
      (container.querySelector(`[data-testid="hr-attendance-corr-note-${CORR_1_ID}"]`) as FakeDomNode).value,
    ).toBe('Ghi chú duyệt cấp 1');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('Không thể lưu giải trình'),
      'error',
    );

    // Final approve succeeds cleanly and fires success toast
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-attendance-corr-approve-final"]')!);
    });
    await act(async () => {
      resolveFinal({ requestId: CORR_2_ID, status: 'approved', attendanceLogId: null });
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 2, 'final approval toast fired');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrAttendance.corrections.toastApprovedFinal,
      'success',
    );
  });

  it('uses row-scoped Button loading on HrShiftsPanel swaps and optimistic exception rollback + toast on HrAttendancePage', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const weekStart = mondayOfWeekLocal(vietnamToday(new Date()));
    testState.rosterGetImpl = async () => makeShiftRoster(weekStart);
    testState.swapsListImpl = async () => makeShiftSwaps();
    let resolveSwap!: (res: HrShiftSwapView) => void;
    testState.swapApproveImpl = async () =>
      new Promise<HrShiftSwapView>((resolve) => {
        resolveSwap = resolve;
      });

    const shiftsRoot = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(shiftsRoot);

    await act(async () => {
      shiftsRoot.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrShiftsPanel legalEntityId={LE_ID} canManageOrgRoster={true} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector(`[data-testid="hr-shift-swap-approve-${SWAP_1_ID}"]`) !== null,
      'shift swaps rendered',
    );

    // Click swap 1 approve -> only swap 1 gets aria-busy="true" & data-loading=""
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-shift-swap-approve-${SWAP_1_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-shift-swap-approve-${SWAP_1_ID}"]`)!.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelector(`[data-testid="hr-shift-swap-approve-${SWAP_2_ID}"]`)!.getAttribute('aria-busy')).toBeNull();
    expect(container.querySelector(`[data-testid="hr-shift-swap-approve-${SWAP_2_ID}"]`)!.disabled).toBe(true);

    await act(async () => {
      resolveSwap({ ...makeShiftSwaps().swaps[0]!, status: 'approved' });
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 1, 'swap approve toast fired');
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrAttendance.shifts.toastSwapApproved, 'success');

    // Mount HrAttendancePage to verify optimistic decideExceptionMut & error rollback + toast
    await act(async () => {
      shiftsRoot.unmount();
    });
    const pageContainer = new FakeDomNode(1, 'div');
    body.appendChild(pageContainer);
    const attRoot = createRoot(pageContainer as unknown as Element);
    domHarness.setMountedRoot(attRoot);

    testState.attendanceListImpl = async () => makeAttendanceList(month);
    let rejectExc!: (err: Error) => void;
    testState.decideExceptionImpl = async () =>
      new Promise((_resolve, reject) => {
        rejectExc = reject;
      });

    await act(async () => {
      attRoot.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrAttendancePage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => pageContainer.querySelector(`[data-testid="hr-attendance-approve-exc-${LOG_EXC_ID}"]`) !== null,
      'attendance page rendered with exception button',
    );

    await act(async () => {
      clickNode(pageContainer.querySelector(`[data-testid="hr-attendance-approve-exc-${LOG_EXC_ID}"]`)!);
    });
    // Optimistically removes pending approve button immediately
    expect(pageContainer.querySelector(`[data-testid="hr-attendance-approve-exc-${LOG_EXC_ID}"]`)).toBeNull();

    // Error rolls back exception row button & fires error toast
    await act(async () => {
      rejectExc(new Error('Lỗi duyệt ngoại lệ'));
    });
    await waitUntil(
      () => pageContainer.querySelector(`[data-testid="hr-attendance-approve-exc-${LOG_EXC_ID}"]`) !== null,
      'exception approve button restored on error',
    );
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      expect.stringContaining('Lỗi duyệt ngoại lệ'),
      'error',
    );
  });

  it('enforces UI invariants, VI/EN lockstep parity, zero em/en dashes, and coworker terminology across S31-2 files', () => {
    const ownedFiles = [
      '../src/routes/hr-attendance.tsx',
      '../src/components/hr-approval-hub-panel.tsx',
      '../src/components/hr-shifts-panel.tsx',
      '../src/components/hr-shift-schedule-ai-panel.tsx',
      '../src/components/hr-timesheet-freeze-panel.tsx',
      '../src/components/hr-timesheet-ai-panel.tsx',
      '../src/components/hr-stage9a-attendance-panels.tsx',
      '../src/components/hr-stage11a-holiday-ot-panels.tsx',
      '../src/components/hr-attendance-import-panel.tsx',
      '../src/components/hr-geofence-panel.tsx',
      '../src/components/hr-leave-carryover-panel.tsx',
      '../src/components/hr-chat-settings-panel.tsx',
    ];

    for (const relPath of ownedFiles) {
      const src = readFileSync(new URL(relPath, import.meta.url), 'utf8');
      expect(src, relPath).not.toContain('text-subtle-foreground');
      expect(src, relPath).not.toContain('scroll-fade-x');
      expect(src, relPath).not.toContain('animation-timeline');
      expect(src, relPath).not.toContain('TableSkeleton');
      expect(src, relPath).not.toContain('RowsSkeleton');
      expect(src, relPath).not.toContain('animate-spin');
      expect(src, relPath).not.toMatch(/import\s+\{[^}]*\bgetCurrentOrg\b[^}]*\}\s+from\s+['"][^'"]*lib\/api\.ts['"]/);
    }

    const hubSrc = readFileSync(new URL('../src/components/hr-approval-hub-panel.tsx', import.meta.url), 'utf8');
    expect(hubSrc).toContain('<p className="font-medium">{triageResult.summary}</p>');
    expect(hubSrc).toContain('data-testid="hr-hub-ly-triage-card"');

    const attSrc = readFileSync(new URL('../src/routes/hr-attendance.tsx', import.meta.url), 'utf8');
    expect(attSrc).toContain('id="hr-attendance-tabpanel-approvals"');
    expect(attSrc).toContain('id="hr-attendance-tabpanel-shifts"');
    expect(attSrc).toContain('id="hr-attendance-tabpanel-timesheet"');
    expect(attSrc).toContain('id="hr-attendance-tabpanel-attendance"');
    expect(attSrc).not.toMatch(/role="tablist"/);

    expect(collectLeafKeys(viMessages.hrAttendance)).toEqual(collectLeafKeys(enMessages.hrAttendance));
    const leaves = [
      ...collectLeafValues(viMessages.hrAttendance),
      ...collectLeafValues(enMessages.hrAttendance),
    ];
    for (const s of leaves) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý|chatbot/i);
    }
  });
});
