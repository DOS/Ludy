// SPDX-License-Identifier: AGPL-3.0-only
// Stage 31 S31-1 UI/UX craft tests for /hr/employees (#9371):
// Tabs variant="line", SegmentedControl + startTransition, shape-matched zero-CLS skeletons,
// raw Table focusability & non-animated ResizeObserver scroll fade, optimistic operational approvals
// with toast() & cross-org startedOrg/mountedRef rollback safety, toast feedback, ludy-cv-auto,
// contrast/hierarchy, mobile targets, and VI/EN i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrActionFeedResult,
  HrContractConversionAiAuditResult,
  HrContractConversionHubResult,
  HrEmployee,
  HrLeaveRequestActionResult,
  HrLeaveRequestView,
  HrOnboardingSubmissionView,
  HrOvertimeActionResult,
  HrOvertimeRequestView,
  HrProbationPreviewResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import {
  buildHorizontalScrollMask,
  computeHorizontalScrollFade,
  SCROLL_FRAME_FOCUS_CLASS,
} from '../src/components/hr/hr-scroll-fade.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  leaveListImpl: null as null | (() => Promise<HrLeaveRequestView[]>),
  leaveApproveL1Impl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrLeaveRequestActionResult>),
  leaveApproveFinalImpl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrLeaveRequestActionResult>),
  leaveRejectImpl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrLeaveRequestActionResult>),
  onboardingListImpl: null as null | (() => Promise<HrOnboardingSubmissionView[]>),
  onboardingApproveImpl: null as null | ((input: { submissionId: string; note?: string }) => Promise<{ submissionId: string; status: 'approved' }>),
  onboardingRejectImpl: null as null | ((input: { submissionId: string; note?: string }) => Promise<{ submissionId: string; status: 'rejected' }>),
  overtimeListImpl: null as null | (() => Promise<HrOvertimeRequestView[]>),
  overtimeApproveL1Impl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrOvertimeActionResult>),
  overtimeApproveFinalImpl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrOvertimeActionResult>),
  overtimeRejectImpl: null as null | ((input: { requestId: string; note?: string }) => Promise<HrOvertimeActionResult>),
  conversionAuditImpl: null as null | (() => Promise<HrContractConversionAiAuditResult>),
  offboardingSummaryImpl: null as null | (() => Promise<never>),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance', 'sign'], aiEnabled: false }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance', 'sign'],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useRouter: () => ({ history: { push: vi.fn() } }),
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
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            if (joined === 'hr.leaveRequests.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.leaveListImpl) return testState.leaveListImpl();
                  return new Promise<HrLeaveRequestView[]>(() => undefined);
                },
              };
            }
            if (joined === 'hr.onboarding.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.onboardingListImpl) return testState.onboardingListImpl();
                  return new Promise<HrOnboardingSubmissionView[]>(() => undefined);
                },
              };
            }
            if (joined === 'hr.overtimeRequests.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.overtimeListImpl) return testState.overtimeListImpl();
                  return new Promise<HrOvertimeRequestView[]>(() => undefined);
                },
              };
            }
            if (joined === 'hr.overtimeRequests.settings.get') {
              return {
                queryKey,
                queryFn: async () => ({ requireL1: false }),
              };
            }
            return {
              queryKey,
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
        leaveRequests: {
          approveL1: async (input: { requestId: string; note?: string }) => {
            if (!testState.leaveApproveL1Impl) throw new Error('leaveApproveL1Impl not configured');
            return testState.leaveApproveL1Impl(input);
          },
          approveFinal: async (input: { requestId: string; note?: string }) => {
            if (!testState.leaveApproveFinalImpl) throw new Error('leaveApproveFinalImpl not configured');
            return testState.leaveApproveFinalImpl(input);
          },
          reject: async (input: { requestId: string; note?: string }) => {
            if (!testState.leaveRejectImpl) throw new Error('leaveRejectImpl not configured');
            return testState.leaveRejectImpl(input);
          },
        },
        onboarding: {
          approve: async (input: { submissionId: string; note?: string }) => {
            if (!testState.onboardingApproveImpl) throw new Error('onboardingApproveImpl not configured');
            return testState.onboardingApproveImpl(input);
          },
          reject: async (input: { submissionId: string; note?: string }) => {
            if (!testState.onboardingRejectImpl) throw new Error('onboardingRejectImpl not configured');
            return testState.onboardingRejectImpl(input);
          },
        },
        overtimeRequests: {
          approveL1: async (input: { requestId: string; note?: string }) => {
            if (!testState.overtimeApproveL1Impl) throw new Error('overtimeApproveL1Impl not configured');
            return testState.overtimeApproveL1Impl(input);
          },
          approveFinal: async (input: { requestId: string; note?: string }) => {
            if (!testState.overtimeApproveFinalImpl) throw new Error('overtimeApproveFinalImpl not configured');
            return testState.overtimeApproveFinalImpl(input);
          },
          reject: async (input: { requestId: string; note?: string }) => {
            if (!testState.overtimeRejectImpl) throw new Error('overtimeRejectImpl not configured');
            return testState.overtimeRejectImpl(input);
          },
          settings: { set: vi.fn() },
        },
        contract: {
          conversionAiAudit: async () => {
            if (!testState.conversionAuditImpl) throw new Error('conversionAuditImpl not configured');
            return testState.conversionAuditImpl();
          },
          oneClickConvert: vi.fn(),
        },
        payroll: {
          offboardingPack: {
            summary: async () => {
              if (testState.offboardingSummaryImpl) return testState.offboardingSummaryImpl();
              return new Promise(() => undefined);
            },
            export: vi.fn(),
          },
        },
      },
      legalEntities: {
        list: async () => [],
      },
    },
    clientForOrg: () => ({
      hr: {
        payroll: {
          offboardingPack: {
            summary: async () => {
              if (testState.offboardingSummaryImpl) return testState.offboardingSummaryImpl();
              return new Promise(() => undefined);
            },
            export: vi.fn(),
          },
        },
        offboarding: { settleAndClose: vi.fn() },
      },
      legalEntities: { list: async () => [] },
    }),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 binds FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  DepartmentsSection,
  Detail,
  HrEmployeesPage,
  LeaveApprovalQueue,
} = await import('../src/routes/hr-employees.tsx');
const { HrActionFeedPanel } = await import('../src/components/hr-action-feed-panel.tsx');
const { HrContractLifecyclePanel } = await import('../src/components/hr-contract-lifecycle-panel.tsx');
const { HrEmployeeBulkModal } = await import('../src/components/hr-employee-bulk-modal.tsx');
const { HrProbationPanel } = await import('../src/components/hr-probation-panel.tsx');
const { HrProbationQueuePanel } = await import('../src/components/hr-probation-queue-panel.tsx');
const { SeveranceCalculatorPanel } = await import('../src/components/hr-severance-panel.tsx');
const { HrOnboardingReviewQueue, HrOvertimeReviewQueue } = await import('../src/components/hr-stage5b-queues.tsx');
const { HrTeamDirectoryWorkspace } = await import('../src/components/hr-team-directory-panel.tsx');
const { HrContractConversionHubPanel } = await import('../src/components/hr/HrContractConversionHubPanel.tsx');
const { HrOffboardingHubPanel } = await import('../src/components/hr/HrOffboardingHubPanel.tsx');
const { HrOffboardingPackCard } = await import('../src/components/hr/HrOffboardingPackCard.tsx');
const { HrBulkPreviewSkeleton } = await import('../src/components/hr/hr-skeletons.tsx');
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

function selectOption(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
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

const LE_ID = '00000000-0000-7000-8000-000000003101';
const DEPT_ID = '00000000-0000-7000-8000-000000003102';
const EMP_ID = '00000000-0000-7000-8000-000000003103';
const EMP_2_ID = '00000000-0000-7000-8000-000000003104';
const LEAVE_1_ID = '00000000-0000-7000-8000-000000003111';
const LEAVE_2_ID = '00000000-0000-7000-8000-000000003112';
const OB_1_ID = '00000000-0000-7000-8000-000000003121';
const OB_2_ID = '00000000-0000-7000-8000-000000003122';
const OT_1_ID = '00000000-0000-7000-8000-000000003131';
const OT_2_ID = '00000000-0000-7000-8000-000000003132';

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Công ty Mẫu',
    kind: 'company',
    taxCode: '0100000001',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

function makeLeaveRow(overrides: Partial<HrLeaveRequestView> = {}): HrLeaveRequestView {
  return {
    id: LEAVE_1_ID,
    legalEntityId: LE_ID,
    employeeId: EMP_ID,
    employeeName: 'Lê Minh Tâm',
    departmentId: DEPT_ID,
    departmentName: 'Kế toán',
    month: '2026-12',
    startOn: '2026-12-21',
    endOn: '2026-12-22',
    kind: 'annual_leave',
    days: '2',
    status: 'pending_l1',
    reason: 'Nghỉ phép gia đình',
    decisionNote: null,
    l1ApproverUserId: null,
    l1ApproverName: null,
    l1ActedAt: null,
    finalActedBy: null,
    finalActedByName: null,
    finalActedAt: null,
    payrollLeaveEntryId: null,
    createdAt: '2026-12-15T08:00:00.000Z',
    updatedAt: '2026-12-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeOnboardingRow(overrides: Partial<HrOnboardingSubmissionView> = {}): HrOnboardingSubmissionView {
  return {
    id: OB_1_ID,
    employeeId: EMP_ID,
    employeeName: 'Nguyễn Văn An',
    legalEntityId: LE_ID,
    departmentName: 'Kỹ thuật',
    status: 'pending',
    contactConfirmed: true,
    idConfirmed: true,
    bankConfirmed: true,
    handbookConfirmed: true,
    address: '12 Lê Lợi',
    birthDate: '1994-05-01',
    bankCode: 'VCB',
    bankAccountMasked: '***6789',
    hasIdentityNumber: true,
    hasBankAccount: true,
    hasTaxCode: true,
    hasInsuranceNumber: true,
    note: 'Hồ sơ nhập việc mới',
    decisionNote: null,
    reviewedBy: null,
    reviewedAt: null,
    createdAt: '2026-12-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeOvertimeRow(overrides: Partial<HrOvertimeRequestView> = {}): HrOvertimeRequestView {
  return {
    id: OT_1_ID,
    employeeId: EMP_ID,
    employeeName: 'Trần Thị Bình',
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    departmentName: 'Kinh doanh',
    month: '2026-12',
    workDate: '2026-12-16',
    hours: '3.0',
    dayType: 'weekday',
    isNight: false,
    creditToCompOff: false,
    multiplierPercent: 150,
    ruleStatus: 'commentary',
    ruleId: 'overtime_multiples.normal_day',
    status: 'pending_final',
    l1ApproverUserId: null,
    l1ActedAt: null,
    finalActedBy: null,
    finalActedAt: null,
    reason: 'Chốt báo cáo cuối tháng',
    decisionNote: null,
    monthHoursTotal: '12',
    exceedsMonthlyCap: false,
    dayHoursTotal: '3',
    exceedsDailyCap: false,
    createdAt: '2026-12-15T08:00:00.000Z',
    ...overrides,
  };
}

function makeConversionHubData(): HrContractConversionHubResult {
  return {
    asOf: '2026-12-16',
    horizonDays: 30,
    legalEntityId: LE_ID,
    hasOverdueViolations: false,
    summary: {
      totalActionable: 2,
      returnedCount: 2,
      probationOverdueCount: 0,
      probationEndingCount: 1,
      fixedTermPast30dAutoIndefiniteCount: 0,
      fixedTermWithin30dDeadlineCount: 0,
      fixedTermExpiringCount: 1,
      finalFixedTermMustIndefiniteCount: 0,
      art20AutoIndefiniteCount: 0,
      mustConvertToIndefiniteCount: 0,
      probationExceedsCapCount: 0,
      draftAddendumCount: 0,
      hasOverdueViolations: false,
    },
    items: [
      {
        employeeId: EMP_ID,
        employeeCode: 'NV-3103',
        displayName: 'Phạm Thị Thử Việc',
        legalEntityId: LE_ID,
        departmentId: DEPT_ID,
        departmentName: 'Kinh doanh',
        jobTitle: 'Chuyên viên',
        employmentId: '00000000-0000-7000-8000-000000003141',
        effectiveFrom: '2026-10-20',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2027-10-19',
        bucket: 'probation_ending',
        urgencyRank: 2,
        daysDelta: 5,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-12-21',
        probationCapDays: 60,
        probationUsedDays: 55,
        probationRemainingCapDays: 5,
        maxProbationExtendedUntil: '2026-12-26',
        probationExceedsCap: false,
        latestProbationReviewId: null,
        latestProbationDecision: null,
        fixedTermSequence: 1,
        consecutiveFixedTermCount: 1,
        daysPastContractExpiry: null,
        conversionDeadlineOn: null,
        art20AutoIndefiniteTriggered: false,
        mustConvertToIndefinite: false,
        recommendedAction: 'review_probation',
        latestAddendumId: null,
        latestAddendumNumber: null,
        latestAddendumStatus: null,
        latestAddendumEsignStatus: null,
        statutoryReason: 'Sắp hết thời gian thử việc theo Điều 25 BLLĐ 2019.',
      },
      {
        employeeId: EMP_2_ID,
        employeeCode: 'NV-3104',
        displayName: 'Hoàng Văn Hết Hạn',
        legalEntityId: LE_ID,
        departmentId: DEPT_ID,
        departmentName: 'Kỹ thuật',
        jobTitle: 'Kỹ sư',
        employmentId: '00000000-0000-7000-8000-000000003142',
        effectiveFrom: '2025-12-28',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2026-12-27',
        bucket: 'fixed_term_expiring',
        urgencyRank: 4,
        daysDelta: 11,
        probationRoleTier: null,
        probationEndOn: null,
        probationCapDays: null,
        probationUsedDays: null,
        probationRemainingCapDays: null,
        maxProbationExtendedUntil: null,
        probationExceedsCap: false,
        latestProbationReviewId: null,
        latestProbationDecision: null,
        fixedTermSequence: 1,
        consecutiveFixedTermCount: 1,
        daysPastContractExpiry: -11,
        conversionDeadlineOn: '2027-01-26',
        art20AutoIndefiniteTriggered: false,
        mustConvertToIndefinite: false,
        recommendedAction: 'renew_fixed_term',
        latestAddendumId: null,
        latestAddendumNumber: null,
        latestAddendumStatus: null,
        latestAddendumEsignStatus: null,
        statutoryReason: 'Hợp đồng xác định thời hạn lần 1 sắp hết hạn sau 11 ngày.',
      },
    ],
  };
}

function makeActionFeedData(): HrActionFeedResult {
  return {
    todayVn: '2026-12-16',
    windowDays: 30,
    callerRole: 'owner',
    isL1Manager: false,
    llmCost: 0,
    items: [
      {
        id: 'probation-upcoming',
        category: 'probation',
        bucket: 'within_7d',
        count: 1,
        dueDate: '2026-12-21',
        daysRemaining: 5,
        href: '/hr/employees?focus=probation',
        tabHint: 'probation',
        severity: 'warn',
      },
      {
        id: 'pending-approvals',
        category: 'pending_approvals',
        bucket: 'attention',
        count: 2,
        dueDate: null,
        daysRemaining: null,
        href: '/hr/employees',
        tabHint: 'approvals',
        severity: 'warn',
      },
    ],
    bucketCounts: {
      total: 2,
      overdue: 0,
      within_7d: 1,
      days_8_15: 0,
      days_16_30: 0,
      attention: 1,
    },
    weeklyBrief: [],
  };
}

function makeSampleEmployee(): HrEmployee {
  return {
    id: EMP_ID,
    legalEntityId: LE_ID,
    displayName: 'Nguyễn Thị Canary',
    departmentId: DEPT_ID,
    departmentName: 'Kế toán',
    jobTitle: 'Kế toán tổng hợp',
    linkedUserId: null,
    linkedMemberName: null,
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    current: null,
    hasIdentityNumber: true,
    hasAccountNumber: true,
    contractAlerts: [],
    address: '10 Đường Thử Nghiệm',
    identityNumber: '079000000001',
    accountNumber: '190300000001',
    workPermitNumber: null,
    bankCode: 'VCB',
    birthDate: '1992-04-15',
    taxCode: '0100000001',
    insuranceNumber: '7900000001',
    finalizationAuthorizedYears: [],
    erased: false,
    employments: [],
    dependents: [],
  };
}

function renderSsr(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

const domHarness = createScopedDomHarness();

describe('Stage 31 S31-1 /hr/employees UI/UX craft and optimistic approvals (#9371)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    setCurrentOrg('demo-org');
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.leaveListImpl = null;
    testState.leaveApproveL1Impl = null;
    testState.leaveApproveFinalImpl = null;
    testState.leaveRejectImpl = null;
    testState.onboardingListImpl = null;
    testState.onboardingApproveImpl = null;
    testState.onboardingRejectImpl = null;
    testState.overtimeListImpl = null;
    testState.overtimeApproveL1Impl = null;
    testState.overtimeApproveFinalImpl = null;
    testState.overtimeRejectImpl = null;
    testState.conversionAuditImpl = null;
    testState.offboardingSummaryImpl = null;
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setCurrentOrg('demo-org');
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  it('uses Tabs variant="line" and SegmentedControl with interactive transition filtering', async () => {
    const teamHtml = renderSsr(<HrTeamDirectoryWorkspace mode="manager" entities={ENTITIES} />);
    expect(teamHtml).toContain('data-slot="tabs"');
    expect(teamHtml).toContain('data-variant="line"');
    expect(teamHtml).toContain('role="tablist"');

    const severanceHtml = renderSsr(<SeveranceCalculatorPanel employeeId={EMP_ID} employeeEndedOn="2026-12-31" />);
    expect(severanceHtml).toContain('data-slot="tabs"');
    expect(severanceHtml).toContain('data-variant="line"');
    expect(severanceHtml).toContain(`allowance-tab-art46-${EMP_ID}`);
    expect(severanceHtml).toContain(`allowance-tab-art47-${EMP_ID}`);
    expect(severanceHtml).toContain(`allowance-tabpanel-art46-${EMP_ID}`);
    expect(severanceHtml).toContain('data-testid="hr-severance-tab-art46"');
    expect(severanceHtml).toContain('data-testid="hr-severance-tab-art47"');

    const jobLossHtml = renderSsr(
      <SeveranceCalculatorPanel employeeId={EMP_ID} employeeEndedOn="2026-12-31" initialMode="job_loss" />,
    );
    expect(jobLossHtml).toContain(`allowance-tabpanel-art47-${EMP_ID}`);

    const bulkHtml = renderSsr(
      <HrEmployeeBulkModal entities={ENTITIES} onClose={() => {}} onImported={() => {}} />,
    );
    expect(bulkHtml).toContain('data-slot="tabs"');
    expect(bulkHtml).toContain('data-variant="line"');
    expect(bulkHtml).toContain('data-testid="hr-bulk-tab-import"');
    expect(bulkHtml).toContain('data-testid="hr-bulk-tab-export"');

    const feedHtml = renderSsr(<HrActionFeedPanel initialData={makeActionFeedData()} orgSlug="demo-org" />);
    expect(feedHtml).toContain('role="radiogroup"');
    expect(feedHtml).toContain('role="radio"');
    expect(feedHtml).toContain('data-testid="hr-action-feed-filters"');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrContractConversionHubPanel entities={ENTITIES} dataOverride={makeConversionHubData()} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const filters = container.querySelector('[data-testid="hr-contract-conversion-filters"]');
    expect(filters?.getAttribute('role')).toBe('radiogroup');
    expect(container.querySelector('[data-testid="hr-contract-conversion-filter-all"]')?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-contract-conversion-filter-probation"]')!);
    });

    expect(container.querySelector('[data-testid="hr-contract-conversion-filter-probation"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector(`[data-testid="hr-contract-conversion-row-${EMP_ID}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="hr-contract-conversion-row-${EMP_2_ID}"]`)).toBeNull();
  });

  it('renders shape-matched zero-CLS skeletons (aria-busy="true", never role="status") across loading states', async () => {
    const detailHtml = renderSsr(<Detail employeeId={EMP_ID} owner onClose={() => {}} />);
    expect(detailHtml).toContain('data-testid="hr-employee-detail-skeleton"');
    expect(detailHtml).toContain('aria-busy="true"');
    expect(detailHtml).not.toContain('role="status"');

    const leaveHtml = renderSsr(<LeaveApprovalQueue />);
    expect(leaveHtml).toContain('data-testid="hr-leave-queue-skeleton"');
    expect(leaveHtml).toContain('aria-busy="true"');
    expect(leaveHtml).not.toContain('role="status"');

    const obHtml = renderSsr(<HrOnboardingReviewQueue />);
    expect(obHtml).toContain('data-testid="hr-onboarding-queue-skeleton"');
    expect(obHtml).toContain('aria-busy="true"');

    const otHtml = renderSsr(<HrOvertimeReviewQueue />);
    expect(otHtml).toContain('data-testid="hr-overtime-queue-skeleton"');
    expect(otHtml).toContain('aria-busy="true"');

    const probQueueHtml = renderSsr(<HrProbationQueuePanel entities={ENTITIES} />);
    expect(probQueueHtml).toContain('data-testid="hr-probation-queue-skeleton"');
    expect(probQueueHtml).toContain('aria-busy="true"');

    const lifecycleHtml = renderSsr(<HrContractLifecyclePanel entities={ENTITIES} />);
    expect(lifecycleHtml).toContain('data-testid="hr-contract-lifecycle-skeleton"');
    expect(lifecycleHtml).toContain('aria-busy="true"');

    const conversionHtml = renderSsr(<HrContractConversionHubPanel entities={ENTITIES} />);
    expect(conversionHtml).toContain('data-testid="hr-contract-conversion-skeleton"');
    expect(conversionHtml).toContain('aria-busy="true"');

    const offboardingHubHtml = renderSsr(<HrOffboardingHubPanel entities={ENTITIES} />);
    expect(offboardingHubHtml).toContain('data-testid="hr-offboarding-hub-skeleton"');
    expect(offboardingHubHtml).toContain('aria-busy="true"');

    const actionFeedHtml = renderSsr(<HrActionFeedPanel entities={ENTITIES} orgSlug="demo-org" />);
    expect(actionFeedHtml).toContain('data-testid="hr-action-feed-skeleton"');
    expect(actionFeedHtml).toContain('aria-busy="true"');

    const deptsHtml = renderSsr(
      <DepartmentsSection
        departments={[]}
        showArchived={false}
        onShowArchivedChange={() => {}}
        loading
      />,
    );
    expect(deptsHtml).toContain('data-testid="hr-departments-skeleton"');
    expect(deptsHtml).toContain('aria-busy="true"');

    const pageHtml = renderSsr(<HrEmployeesPage />);
    expect(pageHtml).toContain('data-testid="hr-employees-list-skeleton"');

    const bulkSkeletonHtml = renderSsr(<HrBulkPreviewSkeleton />);
    expect(bulkSkeletonHtml).toContain('data-testid="hr-bulk-preview-skeleton"');
    expect(bulkSkeletonHtml).toContain('aria-busy="true"');
    expect(bulkSkeletonHtml).not.toContain('role="status"');

    // Verify HrOffboardingPackCard active pending state renders HrHubSkeleton (never plain-text loading)
    testState.offboardingSummaryImpl = () => new Promise<never>(() => undefined);
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrOffboardingPackCard orgSlug="demo-org" entitiesOverride={ENTITIES} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="hr-offboarding-pack-skeleton"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-offboarding-pack-skeleton"]')?.getAttribute('aria-busy')).toBe('true');
  });

  it('exposes WCAG 2.2 AA Table container focusability and non-animated ResizeObserver edge scroll fade', () => {
    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 400, clientWidth: 400 })).toEqual({
      start: false,
      end: false,
    });
    expect(computeHorizontalScrollFade({ scrollLeft: 0, scrollWidth: 800, clientWidth: 400 })).toEqual({
      start: false,
      end: true,
    });
    expect(computeHorizontalScrollFade({ scrollLeft: 80, scrollWidth: 800, clientWidth: 400 })).toEqual({
      start: true,
      end: true,
    });
    expect(buildHorizontalScrollMask({ start: false, end: false })).toBeUndefined();
    expect(buildHorizontalScrollMask({ start: true, end: true })?.maskImage).toContain('var(--foreground)');
    expect(SCROLL_FRAME_FOCUS_CLASS).toContain('has-[[data-slot=table-container]:focus-visible]');
    expect(SCROLL_FRAME_FOCUS_CLASS).not.toContain('scroll-fade-x');

    const preview: HrProbationPreviewResult = {
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Thị Canary',
      linkedUserId: null,
      departmentName: 'Kế toán',
      jobTitle: 'Kế toán tổng hợp',
      probationEndOn: '2026-11-30',
      periodStart: '2026-10-01',
      periodEnd: '2026-11-30',
      projectsAvailable: true,
      completedTasksCount: 1,
      completedTasks: [
        {
          taskId: '00000000-0000-7000-8000-000000003151',
          projectId: '00000000-0000-7000-8000-000000003152',
          projectName: 'Triển khai pilot',
          title: 'Hoàn thiện checklist bàn giao',
          completedAt: '2026-11-15T09:00:00.000Z',
        },
      ],
      attendance: {
        monthCount: 2,
        annualLeaveDays: '1',
        personalPaidLeaveDays: '0',
        unpaidLeaveDays: '0',
        sicknessBhxhDays: '0',
        maternityBhxhDays: '0',
        overtimeHours: '0',
        overtimeRequestsCount: 0,
      },
    };
    // Note: probation preview uses active range from useState/employments. Pass employments so previewQ queryKey aligns when default dates resolve.
    testState.queryClient.setQueryData(
      ['hr', 'probation', 'preview', { employeeId: EMP_ID }],
      preview,
    );
    testState.queryClient.setQueryData(
      ['hr', 'probation', 'list', { employeeId: EMP_ID, limit: 20 }],
      [],
    );
    const probationHtml = renderSsr(<HrProbationPanel employeeId={EMP_ID} />);
    expect(probationHtml).toContain('role="group"');
    expect(probationHtml).toContain('tabindex="0"');
    expect(probationHtml).toContain('table-scroll-frame');
    expect(probationHtml).not.toContain('scroll-fade-x');
    expect(probationHtml).not.toContain('animation-timeline');

    const bulkSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'hr-employee-bulk-modal.tsx'),
      'utf8',
    );
    expect(bulkSrc).toContain('useHorizontalScrollFade');
    expect(bulkSrc).toContain('tabIndex: 0');
    expect(bulkSrc).toContain("role: 'group'");
    expect(bulkSrc).not.toContain('scroll-fade-x');
  });

  it('optimistically updates LeaveApprovalQueue with toast feedback, restores row + note on same-org error, and blocks cross-org stale rollback', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    const rowA = makeLeaveRow({ id: LEAVE_1_ID, employeeName: 'Lê Minh Tâm', status: 'pending_l1' });
    let rows = [rowA];
    testState.leaveListImpl = async () => rows;

    let resolveL1!: (val: HrLeaveRequestActionResult) => void;
    testState.leaveApproveL1Impl = () =>
      new Promise<HrLeaveRequestActionResult>((resolve) => {
        resolveL1 = resolve;
      });
    let rejectCall!: (err: Error) => void;
    testState.leaveRejectImpl = () =>
      new Promise<HrLeaveRequestActionResult>((_resolve, reject) => {
        rejectCall = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <LeaveApprovalQueue />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-leave-queue-approve-l1"]') !== null,
      'leave queue loaded',
    );

    // 1. Switch filter to pending_l1, type note, approve L1 -> row hides optimistically while pending!
    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-leave-queue-filter"]')!, 'pending_l1');
    });
    const pendingL1Key = ['hr', 'leaveRequests', 'list', { limit: 100, status: 'pending_l1' }];
    testState.queryClient.setQueryData(pendingL1Key, [rowA]);
    await waitUntil(
      () => container.querySelector('[data-testid="hr-leave-queue-approve-l1"]') !== null,
      'pending_l1 row ready',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-leave-queue-approve-l1"]')!);
    });
    expect(container.querySelector('[data-testid="hr-leave-queue-row"]')).toBeNull();

    rows = [];
    await act(async () => {
      resolveL1({ requestId: LEAVE_1_ID, status: 'pending_final', payrollLeaveEntryId: null });
    });
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrEmployees.toast.leaveL1Approved);

    // 2. Switch back to All ('') with row pending_final, type rejection note, reject -> rolls back row + restores note + emits error toast!
    const allKey = ['hr', 'leaveRequests', 'list', { limit: 100 }];
    const rowPendingFinal = makeLeaveRow({ id: LEAVE_1_ID, status: 'pending_final', employeeName: 'Lê Minh Tâm' });
    rows = [rowPendingFinal];
    testState.queryClient.setQueryData(allKey, [rowPendingFinal]);
    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-leave-queue-filter"]')!, '');
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-leave-queue-reject"]') !== null,
      'pending_final row rendered',
    );

    await act(async () => {
      setInputValue(container.querySelector('[data-testid="hr-leave-queue-note"]')!, 'Trùng lịch dự án');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-leave-queue-reject"]')!);
    });

    // While pending under All filter, row optimistically reflects rejected status (hides pending buttons) and clears typed note.
    expect(container.querySelector('[data-testid="hr-leave-queue-reject"]')).toBeNull();
    expect(container.textContent).toContain(viMessages.hrMy.leave.statuses.rejected);

    await act(async () => {
      rejectCall(new Error('Lỗi kết nối'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-leave-queue-reject"]') !== null,
      'leave reject rolled back',
    );
    expect((container.querySelector('[data-testid="hr-leave-queue-note"]') as FakeDomNode).value).toBe('Trùng lịch dự án');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrEmployees.toast.rollbackFailed.replace('{message}', 'Lỗi kết nối'),
      'error',
    );

    // 3. Cross-org race guard: start reject in org-a, switch to org-b, fail org-a -> org-b cache & UI stay untouched!
    let rejectOrgA!: (err: Error) => void;
    testState.leaveRejectImpl = () =>
      new Promise<HrLeaveRequestActionResult>((_resolve, reject) => {
        rejectOrgA = reject;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-leave-queue-reject"]')!);
    });

    const orgBRow = makeLeaveRow({ id: LEAVE_2_ID, employeeName: 'Nhân sự Org B', status: 'pending_final' });
    setCurrentOrg('org-b');
    testState.leaveListImpl = async () => [orgBRow];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(allKey, [orgBRow]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <LeaveApprovalQueue key="org-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOrgA(new Error('Org A timeout'));
    });
    expect(testState.queryClient.getQueryData<HrLeaveRequestView[]>(allKey)).toEqual([orgBRow]);
    expect(container.textContent).toContain('Nhân sự Org B');
    expect(container.textContent).not.toContain('Lê Minh Tâm');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('optimistically updates HrOnboardingReviewQueue & HrOvertimeReviewQueue with cross-org rollback protection', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // 1. HrOnboardingReviewQueue optimistic approve + error rollback + cross-org safety
    setCurrentOrg('org-a');
    const obRowA = makeOnboardingRow({ id: OB_1_ID, employeeName: 'Nguyễn Văn An', status: 'pending' });
    const obAllKey = ['hr', 'onboarding', 'list', { limit: 100 }];
    testState.onboardingListImpl = async () => [obRowA];

    let rejectOb!: (err: Error) => void;
    testState.onboardingApproveImpl = () =>
      new Promise((_resolve, reject) => {
        rejectOb = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrOnboardingReviewQueue key="ob-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-onboarding-queue-approve"]') !== null,
      'onboarding row ready',
    );

    await act(async () => {
      setInputValue(container.querySelector('[data-testid="hr-onboarding-queue-note"]')!, 'Đã đối chiếu CCCD');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-onboarding-queue-approve"]')!);
    });
    // Optimistically transitions to approved while pending (hiding action button)
    expect(container.querySelector('[data-testid="hr-onboarding-queue-approve"]')).toBeNull();
    expect(container.textContent).toContain(viMessages.hrEmployees.onboardingQueue.statuses.approved);

    await act(async () => {
      rejectOb(new Error('Onboarding error'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-onboarding-queue-approve"]') !== null,
      'onboarding rolled back',
    );
    expect((container.querySelector('[data-testid="hr-onboarding-queue-note"]') as FakeDomNode).value).toBe('Đã đối chiếu CCCD');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrEmployees.toast.rollbackFailed.replace('{message}', 'Onboarding error'),
      'error',
    );

    // Cross-org switch while HrOnboardingReviewQueue reject is pending
    const obRowB = makeOnboardingRow({ id: OB_2_ID, employeeName: 'Nhân sự Onboarding Org B', status: 'pending' });
    let rejectObA!: (err: Error) => void;
    testState.onboardingRejectImpl = () =>
      new Promise((_resolve, reject) => {
        rejectObA = reject;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-onboarding-queue-reject"]')!);
    });
    expect(container.querySelector('[data-testid="hr-onboarding-queue-reject"]')).toBeNull();
    setCurrentOrg('org-b');
    testState.onboardingListImpl = async () => [obRowB];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(obAllKey, [obRowB]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrOnboardingReviewQueue key="ob-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();
    await act(async () => {
      rejectObA(new Error('Org A onboarding failure'));
    });
    expect(testState.queryClient.getQueryData<HrOnboardingSubmissionView[]>(obAllKey)).toEqual([obRowB]);
    expect(container.textContent).toContain('Nhân sự Onboarding Org B');
    expect(testState.toastSpy).not.toHaveBeenCalled();

    // Cross-org switch while HrOvertimeReviewQueue reject is pending
    setCurrentOrg('org-a');
    testState.queryClient.clear();
    const otRowA = makeOvertimeRow({ id: OT_1_ID, employeeName: 'Trần Thị Bình', status: 'pending_final' });
    const otRowB = makeOvertimeRow({ id: OT_2_ID, employeeName: 'Nhân sự OT Org B', status: 'pending_final' });
    const otAllKey = ['hr', 'overtimeRequests', 'list', { limit: 100 }];
    testState.overtimeListImpl = async () => [otRowA];
    testState.queryClient.setQueryData(otAllKey, [otRowA]);

    let rejectOtA!: (err: Error) => void;
    testState.overtimeRejectImpl = () =>
      new Promise<HrOvertimeActionResult>((_resolve, reject) => {
        rejectOtA = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrOvertimeReviewQueue key="ot-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-overtime-queue-reject"]') !== null,
      'overtime row ready',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-overtime-queue-reject"]')!);
    });
    expect(container.querySelector('[data-testid="hr-overtime-queue-reject"]')).toBeNull();

    setCurrentOrg('org-b');
    testState.overtimeListImpl = async () => [otRowB];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(otAllKey, [otRowB]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrOvertimeReviewQueue key="ot-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOtA(new Error('Org A OT failure'));
    });
    expect(testState.queryClient.getQueryData<HrOvertimeRequestView[]>(otAllKey)).toEqual([otRowB]);
    expect(container.textContent).toContain('Nhân sự OT Org B');
    expect(container.textContent).not.toContain('Trần Thị Bình');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('emits toast feedback on contract conversion audit, wraps secondary panels in ludy-cv-auto, and satisfies contrast/touch/i18n guards', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    testState.conversionAuditImpl = async () => ({
      ai: 'off',
      tainted: true,
      asOf: '2026-12-16',
      legalEntityId: LE_ID,
      hasOverdueViolations: false,
      summary: 'Chế độ tự động (tắt AI): không có hồ sơ quá hạn.',
      highlights: [],
      nextActions: [],
      deterministicSummary: 'Chế độ tự động (tắt AI): không có hồ sơ quá hạn.',
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrContractConversionHubPanel entities={ENTITIES} dataOverride={makeConversionHubData()} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-contract-conversion-audit-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-contract-conversion-hub-ai-box"]') !== null,
      'audit box rendered',
    );
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrEmployees.contractConversionHub.auditReadyToast);

    // Below-the-fold secondary panels on /hr/employees wrap in ludy-cv-auto for manager
    testState.queryClient.setQueryData(['org', 'get'], {
      id: 'org-1',
      slug: 'demo-org',
      name: 'Công ty Mẫu',
      role: 'owner',
      taxCode: null,
      address: null,
      members: [],
    });
    const pageHtml = renderSsr(<HrEmployeesPage />);
    const cvMatches = pageHtml.match(/class="ludy-cv-auto/g) ?? [];
    expect(cvMatches.length).toBe(7);

    // Detail toggle buttons expose aria-pressed & max-md:min-h-11
    testState.queryClient.setQueryData(
      ['hr', 'payroll', 'employees', 'get', { employeeId: EMP_ID }],
      makeSampleEmployee(),
    );
    const detailHtml = renderSsr(<Detail employeeId={EMP_ID} owner onClose={() => {}} />);
    expect(detailHtml).toContain('aria-pressed="false"');
    expect(detailHtml).toContain('max-md:min-h-11');

    // Audit all 13 owned files for zero forbidden legacy classes / patterns & zero coworker assistant copy
    const rootDir = join(import.meta.dirname, '..');
    const ownedPaths = [
      'src/routes/hr-employees.tsx',
      'src/components/hr-employee-bulk-modal.tsx',
      'src/components/hr-action-feed-panel.tsx',
      'src/components/hr-probation-queue-panel.tsx',
      'src/components/hr-probation-panel.tsx',
      'src/components/hr-contract-lifecycle-panel.tsx',
      'src/components/hr-team-directory-panel.tsx',
      'src/components/hr/HrContractConversionHubPanel.tsx',
      'src/components/hr/HrOffboardingHubPanel.tsx',
      'src/components/hr/HrOffboardingPackCard.tsx',
      'src/components/hr-stage5b-queues.tsx',
      'src/components/hr-severance-panel.tsx',
      'src/components/hr-leave-panel.tsx',
    ];
    for (const rel of ownedPaths) {
      const src = readFileSync(join(rootDir, rel), 'utf8');
      expect(src, rel).not.toContain('text-subtle-foreground');
      expect(src, rel).not.toMatch(/\bTableSkeleton\b/);
      expect(src, rel).not.toMatch(/\bRowsSkeleton\b/);
      expect(src, rel).not.toContain('scroll-fade-x');
      expect(src, rel).not.toContain('animation-timeline');
      expect(src, rel).not.toMatch(/[\u2013\u2014]/u);
    }

    // VI/EN parity for new Stage 31 toast & aria/feedback strings
    expect(Object.keys(viMessages.hrEmployees.toast).sort()).toEqual(
      Object.keys(enMessages.hrEmployees.toast).sort(),
    );
    const newStrings = [
      ...Object.values(viMessages.hrEmployees.toast),
      ...Object.values(enMessages.hrEmployees.toast),
      viMessages.hrEmployees.bulk.previewTableAria,
      enMessages.hrEmployees.bulk.previewTableAria,
      viMessages.hrEmployees.bulk.templateDownloadedToast,
      enMessages.hrEmployees.bulk.templateDownloadedToast,
      viMessages.hrEmployees.bulk.previewReadyToast,
      enMessages.hrEmployees.bulk.previewReadyToast,
      viMessages.hrEmployees.contractConversionHub.auditReadyToast,
      enMessages.hrEmployees.contractConversionHub.auditReadyToast,
      viMessages.hrEmployees.offboardingHub.explainReadyToast,
      enMessages.hrEmployees.offboardingHub.explainReadyToast,
    ];
    for (const text of newStrings) {
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toMatch(/[\u2013\u2014<>]/u);
      expect(text.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
    }
  });
});
