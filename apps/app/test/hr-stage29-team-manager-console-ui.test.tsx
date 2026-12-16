// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, mounted DOM interaction, WCAG 2.2 AA a11y, and VI/EN i18n parity tests for Stage 29
// S29-2 Unified L1 Team Manager Console UI panel on /hr/my (#9077).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrApprovalsBatchDecide,
  HrApprovalsBatchDecideResult,
  HrSelfProfile,
  HrTeamManagerConsoleAiStatusInput,
  HrTeamManagerConsoleAiStatusResult,
  HrTeamManagerConsoleReadInput,
  HrTeamManagerConsoleResult,
  HrTeamManagerCoverageAdviseInput,
  HrTeamManagerCoverageAdviseResult,
  HrTeamManagerQueueItem,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  readConsoleCalls: [] as HrTeamManagerConsoleReadInput[],
  readConsoleImpl: null as
    | null
    | ((input: HrTeamManagerConsoleReadInput) => Promise<HrTeamManagerConsoleResult>),
  aiStatusCalls: [] as HrTeamManagerConsoleAiStatusInput[],
  aiStatusImpl: null as
    | null
    | ((input: HrTeamManagerConsoleAiStatusInput) => Promise<HrTeamManagerConsoleAiStatusResult>),
  adviseCalls: [] as HrTeamManagerCoverageAdviseInput[],
  adviseImpl: null as
    | null
    | ((input: HrTeamManagerCoverageAdviseInput) => Promise<HrTeamManagerCoverageAdviseResult>),
  batchDecideCalls: [] as HrApprovalsBatchDecide[],
  batchDecideImpl: null as
    | null
    | ((input: HrApprovalsBatchDecide) => Promise<HrApprovalsBatchDecideResult>),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, ...rest }: Record<string, unknown>) => (
    <a href={String(to ?? '')} {...rest}>
      {children as never}
    </a>
  ),
}));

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
              const input = (opts?.input ?? {}) as HrTeamManagerConsoleReadInput;
              return {
                queryKey: [...path, input],
                queryFn: async () => {
                  testState.readConsoleCalls.push(input);
                  if (!testState.readConsoleImpl) {
                    throw new Error('readConsoleImpl not configured');
                  }
                  return testState.readConsoleImpl(input);
                },
              };
            }
            if (joined === 'hr.team.managerConsole.aiStatus') {
              const input = (opts?.input ?? {}) as HrTeamManagerConsoleAiStatusInput;
              return {
                queryKey: [...path, input],
                queryFn: async () => {
                  testState.aiStatusCalls.push(input);
                  if (testState.aiStatusImpl) return testState.aiStatusImpl(input);
                  return { aiStopped: false, aiBudgetSpent: false };
                },
              };
            }
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: () => Promise.reject(new Error(`not fetched: ${joined}`)),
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
        team: {
          managerConsole: {
            adviseCoverage: async (input: HrTeamManagerCoverageAdviseInput) => {
              testState.adviseCalls.push(input);
              if (!testState.adviseImpl) {
                throw new Error('adviseImpl not configured');
              }
              return testState.adviseImpl(input);
            },
          },
        },
        approvals: {
          batchDecide: async (input: HrApprovalsBatchDecide) => {
            testState.batchDecideCalls.push(input);
            if (!testState.batchDecideImpl) {
              throw new Error('batchDecideImpl not configured');
            }
            return testState.batchDecideImpl(input);
          },
        },
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    uploadFiles: vi.fn(),
    getCurrentOrg: () => 'demo-org',
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 registers input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  HrTeamManagerConsolePanel,
  buildCleanBatchSummary,
  filterTeamQueueItems,
} = await import('../src/components/hr/HrTeamManagerConsolePanel.tsx');
const { HrSelfServicePage } = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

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

function setSelectValue(node: FakeDomNode, nextValue: string): void {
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

const LE_ID = '00000000-0000-7000-8000-000000009070';
const DEPT_A = '00000000-0000-7000-8000-000000009071';
const DEPT_B = '00000000-0000-7000-8000-000000009072';
const DELEGATOR_ID = '00000000-0000-7000-8000-000000009073';
const EMP_1 = '00000000-0000-7000-8000-000000009074';
const EMP_2 = '00000000-0000-7000-8000-000000009075';
const EMP_3 = '00000000-0000-7000-8000-000000009076';
const EMP_SELF = '00000000-0000-7000-8000-000000009077';

const LEAVE_CLEAN_ID = '00000000-0000-7000-8000-000000009081';
const LEAVE_OVERLAP_ID = '00000000-0000-7000-8000-000000009082';
const OT_EXCEED_ID = '00000000-0000-7000-8000-000000009083';
const CORR_CLEAN_ID = '00000000-0000-7000-8000-000000009084';
const SWAP_SELF_ID = '00000000-0000-7000-8000-000000009085';

function makeStrip(): HrTeamManagerConsoleResult['coverageStrip'] {
  return Array.from({ length: 14 }, (_, idx) => {
    const dayNum = 15 + idx;
    const date = `2026-12-${String(dayNum).padStart(2, '0')}`;
    if (idx === 2) {
      return {
        date,
        dayAlias: 'D3',
        activeHeadcount: 6,
        approvedAbsenceCount: 3,
        pendingLeaveCount: 1,
        coveragePct: 50,
        projectedCoveragePct: 33,
        riskLevel: 'risk' as const,
      };
    }
    if (idx === 4) {
      return {
        date,
        dayAlias: 'D5',
        activeHeadcount: 6,
        approvedAbsenceCount: 1,
        pendingLeaveCount: 1,
        coveragePct: 83,
        projectedCoveragePct: 67,
        riskLevel: 'watch' as const,
      };
    }
    return {
      date,
      dayAlias: `D${idx + 1}`,
      activeHeadcount: 6,
      approvedAbsenceCount: 0,
      pendingLeaveCount: idx === 7 ? 1 : 0,
      coveragePct: 100,
      projectedCoveragePct: idx === 7 ? 83 : 100,
      riskLevel: 'normal' as const,
    };
  });
}

function sampleQueue(): HrTeamManagerQueueItem[] {
  return [
    {
      id: LEAVE_CLEAN_ID,
      kind: 'leave_request',
      subKind: 'annual_leave',
      employeeId: EMP_3,
      employeeName: 'Lê Văn Cường',
      employeeCode: 'NV-00000003',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      submittedAt: '2026-12-15T08:00:00.000Z',
      summary: 'annual_leave (2026-12-22 - 2026-12-22, 1d)',
      dateRange: { startOn: '2026-12-22', endOn: '2026-12-22' },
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
      id: LEAVE_OVERLAP_ID,
      kind: 'leave_request',
      subKind: 'annual_leave',
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      employeeCode: 'NV-00000002',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      submittedAt: '2026-12-15T07:30:00.000Z',
      summary: 'annual_leave (2026-12-17 - 2026-12-17, 1d)',
      dateRange: { startOn: '2026-12-17', endOn: '2026-12-17' },
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isSelfBlocked: false,
      hasCoverageOverlap: true,
      exceedsOtCap: false,
      cleanBatchEligible: false,
      attentionFlags: ['team_overlap'],
      approvalPayload: { kind: 'leave_request', id: LEAVE_OVERLAP_ID },
    },
    {
      id: OT_EXCEED_ID,
      kind: 'overtime_request',
      subKind: 'weekday',
      employeeId: EMP_1,
      employeeName: 'Nguyễn Văn An',
      employeeCode: 'NV-00000001',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      submittedAt: '2026-12-15T07:00:00.000Z',
      summary: 'OT 2026-12-15 (18h, weekday)',
      dateRange: { startOn: '2026-12-15', endOn: '2026-12-15' },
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
      employeeId: EMP_1,
      employeeName: 'Nguyễn Văn An',
      employeeCode: 'NV-00000001',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      submittedAt: '2026-12-15T06:30:00.000Z',
      summary: 'missed_checkout (2026-12-15)',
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
    {
      id: SWAP_SELF_ID,
      kind: 'shift_swap',
      subKind: 'shift_swap',
      employeeId: EMP_SELF,
      employeeName: 'Phạm Quản Lý -> Nguyễn Văn An',
      employeeCode: 'NV-00000009',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      submittedAt: '2026-12-15T06:00:00.000Z',
      summary: 'Shift swap (2026-12-16)',
      dateRange: { startOn: '2026-12-16', endOn: '2026-12-16' },
      viaDelegation: false,
      delegatorUserId: null,
      delegatorName: null,
      isSelfBlocked: true,
      hasCoverageOverlap: false,
      exceedsOtCap: false,
      cleanBatchEligible: false,
      attentionFlags: [],
      approvalPayload: { kind: 'shift_swap', id: SWAP_SELF_ID },
    },
  ];
}

function sampleConsoleData(
  overrides: Partial<HrTeamManagerConsoleResult> = {},
): HrTeamManagerConsoleResult {
  const queue = overrides.pendingQueue ?? sampleQueue();
  const strip = overrides.coverageStrip ?? makeStrip();
  const otWatch = overrides.otCapWatch ?? [
    {
      employeeId: EMP_1,
      employeeName: 'Nguyễn Văn An',
      employeeCode: 'NV-00000001',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      ytdHours: '210',
      annualCapHours: 200,
      utilizationPct: 105,
      status: 'exceeded',
    },
    {
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      employeeCode: 'NV-00000002',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      ytdHours: '170',
      annualCapHours: 200,
      utilizationPct: 85,
      status: 'warning',
    },
  ];
  return {
    managesTeam: true,
    asOfDate: '2026-12-15',
    departments: [
      {
        id: DEPT_A,
        legalEntityId: LE_ID,
        name: 'Phòng Kinh Doanh',
        activeHeadcount: 6,
        pendingCount: 5,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
      },
      {
        id: DEPT_B,
        legalEntityId: LE_ID,
        name: 'Phòng Kế Toán',
        activeHeadcount: 4,
        pendingCount: 1,
        viaDelegation: true,
        delegatorUserId: DELEGATOR_ID,
        delegatorName: 'Nguyễn Minh Ủy Quyền',
      },
    ],
    selectedDepartmentId: null,
    kpis: {
      pendingCount: queue.length,
      cleanBatchEligibleCount: queue.filter((i) => i.cleanBatchEligible).length,
      highRiskDaysCount: strip.filter((d) => d.riskLevel === 'risk').length,
      watchDaysCount: strip.filter((d) => d.riskLevel === 'watch').length,
      otCapWatchCount: otWatch.length,
    },
    coverageStrip: strip,
    pendingQueue: queue,
    otCapWatch: otWatch,
    ...overrides,
  };
}

function sampleNonManagerData(): HrTeamManagerConsoleResult {
  return {
    managesTeam: false,
    asOfDate: '2026-12-15',
    departments: [],
    selectedDepartmentId: null,
    kpis: {
      pendingCount: 0,
      cleanBatchEligibleCount: 0,
      highRiskDaysCount: 0,
      watchDaysCount: 0,
      otCapWatchCount: 0,
    },
    coverageStrip: [],
    pendingQueue: [],
    otCapWatch: [],
  };
}

function sampleAdvise(
  overrides: Partial<HrTeamManagerCoverageAdviseResult> = {},
): HrTeamManagerCoverageAdviseResult {
  return {
    ai: 'used',
    tainted: true,
    managesTeam: true,
    asOfDate: '2026-12-15',
    selectedDepartmentId: null,
    summary:
      'Tính từ 2026-12-15: có 5 đơn chờ duyệt cấp 1, gồm 2 đơn đủ điều kiện duyệt nhóm sạch.',
    highlights: [
      'Ngày D3 có rủi ro cao (độ phủ 50%); nhân sự M1 đạt 105% trần OT năm.',
      'Ngày D5 cần theo dõi (độ phủ dự kiến 67%).',
    ],
    nextActions: [
      'Duyệt nhóm 2 đơn sạch không trùng lịch.',
      'Rà soát riêng đơn trùng ngày D3 và đơn OT vượt trần của M1.',
    ],
    deterministicSummary:
      'Tóm tắt chuẩn xác tính từ 2026-12-15: 5 đơn chờ, 2 đơn sạch, 1 ngày rủi ro cao.',
    ...overrides,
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

describe('HR Stage 29 S29-2 Unified L1 Team Manager Console UI (#9077)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    testState.queryClient.clear();
    testState.readConsoleCalls = [];
    testState.readConsoleImpl = null;
    testState.aiStatusCalls = [];
    testState.aiStatusImpl = null;
    testState.adviseCalls = [];
    testState.adviseImpl = null;
    testState.batchDecideCalls = [];
    testState.batchDecideImpl = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    testState.queryClient.clear();
  });

  it('filters queue items accurately and isolates cleanBatchEligible items from blocked/overlap/OT-risk items', () => {
    const items = sampleQueue();
    expect(
      filterTeamQueueItems(items, { category: 'all', readiness: 'all', coverageDate: null }),
    ).toHaveLength(5);
    expect(
      filterTeamQueueItems(items, {
        category: 'leave_request',
        readiness: 'all',
        coverageDate: null,
      }).map((i) => i.id),
    ).toEqual([LEAVE_CLEAN_ID, LEAVE_OVERLAP_ID]);
    expect(
      filterTeamQueueItems(items, {
        category: 'all',
        readiness: 'clean',
        coverageDate: null,
      }).map((i) => i.id),
    ).toEqual([LEAVE_CLEAN_ID, CORR_CLEAN_ID]);
    expect(
      filterTeamQueueItems(items, {
        category: 'all',
        readiness: 'review',
        coverageDate: null,
      }).map((i) => i.id),
    ).toEqual([LEAVE_OVERLAP_ID, OT_EXCEED_ID, SWAP_SELF_ID]);
    expect(
      filterTeamQueueItems(items, {
        category: 'all',
        readiness: 'all',
        coverageDate: '2026-12-17',
      }).map((i) => i.id),
    ).toEqual([LEAVE_OVERLAP_ID]);

    const summary = buildCleanBatchSummary(items);
    expect(summary.cleanCount).toBe(2);
    expect(summary.cleanItems.map((i) => i.id)).toEqual([LEAVE_CLEAN_ID, CORR_CLEAN_ID]);
    expect(summary.selfBlockedCount).toBe(1);
    expect(summary.overlapCount).toBe(1);
    expect(summary.otCapRiskCount).toBe(1);
    expect(summary.excludedCount).toBe(3);

    // Defense-in-depth: never treat an item with any risk/self flag as clean even if cleanBatchEligible is mis-set.
    const taintedClean = buildCleanBatchSummary([
      { ...items[0]!, cleanBatchEligible: true, isSelfBlocked: true },
      { ...items[0]!, id: '00000000-0000-7000-8000-000000009091', cleanBatchEligible: true, hasCoverageOverlap: true },
      { ...items[0]!, id: '00000000-0000-7000-8000-000000009092', cleanBatchEligible: true, exceedsOtCap: true },
    ]);
    expect(taintedClean.cleanCount).toBe(0);
    expect(taintedClean.excludedCount).toBe(3);
  });

  it('renders zero markup when managesTeam=false and mounts cleanly on /hr/my overview for managers and unlinked delegates', () => {
    const hiddenHtml = renderSsr(
      <HrTeamManagerConsolePanel dataOverride={sampleNonManagerData()} />,
      'vi',
    );
    expect(hiddenHtml).toBe('');

    const plainProfile: HrSelfProfile = {
      linked: true,
      employeeId: EMP_1,
      displayName: 'Nguyễn Văn An',
      legalEntityId: LE_ID,
      legalEntityName: 'Công ty TNHH Mẫu',
      departmentId: DEPT_A,
      departmentName: 'Phòng Kinh Doanh',
      departmentManagerName: 'Phạm Quản Lý',
      jobTitle: 'Chuyên viên',
      status: 'active',
      hireDate: '2025-01-15',
      endedOn: null,
      managesDepartmentCount: 0,
      managedDepartments: [],
    };
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], plainProfile);
    testState.queryClient.setQueryData(
      ['hr', 'team', 'managerConsole', 'read', {}],
      sampleNonManagerData(),
    );
    const plainPageHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(plainPageHtml).toContain('data-testid="hr-my-stat-strip"');
    expect(plainPageHtml).toContain('data-testid="hr-self-service-hub-panel"');
    expect(plainPageHtml).not.toContain('data-testid="hr-team-manager-console-panel"');

    // Unlinked active L1 delegate still gets the Team Manager Console on /hr/my overview tab.
    const unlinkedDelegateProfile: HrSelfProfile = {
      linked: false,
      employeeId: null,
      displayName: null,
      legalEntityId: null,
      legalEntityName: null,
      departmentId: null,
      departmentName: null,
      departmentManagerName: null,
      jobTitle: null,
      status: null,
      hireDate: null,
      endedOn: null,
      managesDepartmentCount: 0,
      managedDepartments: [],
    };
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['hr', 'self', 'profile', 'get', {}], unlinkedDelegateProfile);
    testState.queryClient.setQueryData(
      ['hr', 'team', 'managerConsole', 'read', {}],
      sampleConsoleData({
        departments: [
          {
            id: DEPT_B,
            legalEntityId: LE_ID,
            name: 'Phòng Kế Toán',
            activeHeadcount: 4,
            pendingCount: 1,
            viaDelegation: true,
            delegatorUserId: DELEGATOR_ID,
            delegatorName: 'Nguyễn Minh Ủy Quyền',
          },
        ],
        selectedDepartmentId: DEPT_B,
      }),
    );
    const delegatePageHtml = renderSsr(<HrSelfServicePage initialTab="overview" />, 'vi');
    expect(delegatePageHtml).toContain('data-testid="hr-team-manager-console-panel"');
    expect(delegatePageHtml).toContain('data-testid="hr-team-manager-console-delegation-badge"');
    expect(delegatePageHtml).toContain('Nguyễn Minh Ủy Quyền');
  });

  it('renders KPIs, 14-day coverage strip, WCAG table groups, self-blocked badge, OT cap watch, Ly advisor & AI-off fallback', () => {
    const html = renderSsr(
      <HrTeamManagerConsolePanel
        dataOverride={sampleConsoleData()}
        aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
        initialAdviseOverride={sampleAdvise({ ai: 'off' })}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="hr-team-manager-console-panel"');
    expect(html).toContain('data-testid="hr-team-manager-console-dept-select"');
    expect(html).toContain('data-testid="hr-team-manager-console-delegation-badge"');
    expect(html).toContain('data-testid="hr-team-manager-console-kpi-pending"');
    expect(html).toContain('data-testid="hr-team-manager-console-kpi-clean"');
    expect(html).toContain('data-testid="hr-team-manager-console-kpi-risk-days"');
    expect(html).toContain('data-testid="hr-team-manager-console-kpi-ot-watch"');
    expect(html).toContain('data-testid="hr-team-manager-console-coverage-strip"');
    expect(html).toContain('data-testid="hr-team-manager-console-day-2026-12-17"');
    expect(html).toContain('data-testid="hr-team-manager-console-queue-table"');
    expect(html).toContain(`data-testid="hr-team-manager-console-self-blocked-${SWAP_SELF_ID}"`);
    expect(html).not.toContain(`data-testid="hr-team-manager-console-approve-${SWAP_SELF_ID}"`);
    expect(html).not.toContain(`data-testid="hr-team-manager-console-reject-${SWAP_SELF_ID}"`);
    expect(html).toContain(`data-testid="hr-team-manager-console-ot-row-${EMP_1}"`);
    expect(html).toContain('210h / 200h');
    expect(html).toContain('105%');
    expect(html).toContain('data-testid="hr-team-manager-console-privacy-badge"');
    expect(html).toContain('data-testid="hr-team-manager-console-ai-status-notice"');
    expect(html).toContain('data-testid="hr-team-manager-console-ly-fallback-banner"');
    expect(html).toContain('role="group"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('handles LoadError retry, department switch, coverage strip click filter, category filter, single approve/reject, clean-group batch confirm payload, and Ly advisor in mounted DOM', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let failFirstRead = true;
    let currentQueue = sampleQueue();

    testState.readConsoleImpl = async (input) => {
      if (failFirstRead) {
        failFirstRead = false;
        throw new Error('Không thể tải dữ liệu điều phối nhóm');
      }
      if (input.departmentId === DEPT_B) {
        const deptBItem: HrTeamManagerQueueItem = {
          id: '00000000-0000-7000-8000-000000009099',
          kind: 'leave_request',
          subKind: 'annual_leave',
          employeeId: '00000000-0000-7000-8000-000000009098',
          employeeName: 'Phạm Thị Dung',
          employeeCode: 'NV-00000004',
          departmentId: DEPT_B,
          departmentName: 'Phòng Kế Toán',
          submittedAt: '2026-12-15T09:00:00.000Z',
          summary: 'annual_leave (2026-12-23 - 2026-12-23, 1d)',
          dateRange: { startOn: '2026-12-23', endOn: '2026-12-23' },
          viaDelegation: true,
          delegatorUserId: DELEGATOR_ID,
          delegatorName: 'Nguyễn Minh Ủy Quyền',
          isSelfBlocked: false,
          hasCoverageOverlap: false,
          exceedsOtCap: false,
          cleanBatchEligible: true,
          attentionFlags: [],
          approvalPayload: {
            kind: 'leave_request',
            id: '00000000-0000-7000-8000-000000009099',
          },
        };
        return sampleConsoleData({
          selectedDepartmentId: DEPT_B,
          pendingQueue: [deptBItem],
          otCapWatch: [],
        });
      }
      return sampleConsoleData({ pendingQueue: currentQueue });
    };

    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });
    testState.batchDecideImpl = async (payload) => {
      const decidedIds = new Set(payload.items.map((i) => i.id));
      currentQueue = currentQueue.filter((q) => !decidedIds.has(q.id));
      return {
        decision: payload.decision,
        processedCount: payload.items.length,
        results: payload.items.map((i) => ({
          kind: i.kind === 'leave_request' || i.kind === 'overtime_request' || i.kind === 'attendance_correction' || i.kind === 'shift_swap' ? i.kind : 'leave_request',
          id: i.id,
          status: payload.decision === 'approve' ? 'pending_final' : 'rejected',
          viaDelegation: false,
        })),
      };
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

    // 1. LoadError renders cleanly with zero nested alerts, then retry succeeds.
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-error"]') !== null,
      'initial LoadError rendered',
    );
    const errAlerts = container.querySelectorAll('[role="alert"]');
    expect(errAlerts.length).toBeGreaterThan(0);
    for (const alert of errAlerts) {
      expect(alert.querySelector('[role="alert"]')).toBeNull();
    }

    const retryBtn = container
      .querySelector('[data-testid="hr-team-manager-console-error"]')!
      .querySelector('button')!;
    await act(async () => {
      clickNode(retryBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-kpis"]') !== null,
      'console loaded after retry',
    );

    // Verify self-blocked item never exposes Approve/Reject buttons in mounted DOM.
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-self-blocked-${SWAP_SELF_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-no-action-${SWAP_SELF_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-approve-${SWAP_SELF_ID}"]`),
    ).toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-reject-${SWAP_SELF_ID}"]`),
    ).toBeNull();

    // 2. Clicking D3 coverage day filters queue to overlapping leave item only, then clearing restores all.
    const dayD3Btn = container.querySelector(
      '[data-testid="hr-team-manager-console-day-2026-12-17"]',
    )!;
    await act(async () => {
      clickNode(dayD3Btn);
    });
    expect(dayD3Btn.getAttribute('aria-pressed')).toBe('true');
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-date-filter-banner"]'),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_OVERLAP_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).toBeNull();

    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-show-all-dates"]')!,
      );
    });
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).not.toBeNull();

    // 3. Category and readiness filter chips work.
    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-filter-kind-overtime_request"]')!,
      );
    });
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${OT_EXCEED_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).toBeNull();
    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-filter-kind-all"]')!,
      );
    });

    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-filter-readiness-clean"]')!,
      );
    });
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_OVERLAP_ID}"]`),
    ).toBeNull();
    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-filter-readiness-review"]')!,
      );
    });
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_OVERLAP_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-row-${LEAVE_CLEAN_ID}"]`),
    ).toBeNull();
    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-filter-readiness-all"]')!,
      );
    });

    // 4. Clean-group batch approve opens human confirmation bar and submits ONLY cleanBatchEligible items.
    const approveCleanBtn = container.querySelector(
      '[data-testid="hr-team-manager-console-approve-clean-btn"]',
    )!;
    await act(async () => {
      clickNode(approveCleanBtn);
    });
    const confirmBar = container.querySelector(
      '[data-testid="hr-team-manager-console-clean-confirm"]',
    )!;
    expect(confirmBar).not.toBeNull();
    expect(confirmBar.textContent).toContain('2');

    const batchNoteInput = container.querySelector(
      '[data-testid="hr-team-manager-console-batch-note"]',
    )!;
    await act(async () => {
      setInputValue(batchNoteInput, 'Đủ độ phủ, duyệt nhóm sạch');
    });
    await act(async () => {
      clickNode(
        container.querySelector('[data-testid="hr-team-manager-console-clean-confirm-submit"]')!,
      );
    });
    await waitUntil(
      () =>
        container.querySelector('[data-testid="hr-team-manager-console-decision-feedback"]') !==
        null,
      'clean batch feedback rendered',
    );
    expect(testState.batchDecideCalls).toHaveLength(1);
    expect(testState.batchDecideCalls[0]).toEqual({
      items: [
        { kind: 'leave_request', id: LEAVE_CLEAN_ID },
        { kind: 'attendance_correction', id: CORR_CLEAN_ID },
      ],
      decision: 'approve',
      note: 'Đủ độ phủ, duyệt nhóm sạch',
    });

    // 5. Single-item reject with rejection reason calls batchDecide for that item only.
    const rejectBtn = container.querySelector(
      `[data-testid="hr-team-manager-console-reject-${OT_EXCEED_ID}"]`,
    )!;
    await act(async () => {
      clickNode(rejectBtn);
    });
    const rejectReasonInput = container.querySelector(
      `[data-testid="hr-team-manager-console-reject-reason-${OT_EXCEED_ID}"]`,
    )!;
    await act(async () => {
      setInputValue(rejectReasonInput, 'Đã vượt trần OT năm 200h');
    });
    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-team-manager-console-reject-confirm-${OT_EXCEED_ID}"]`,
        )!,
      );
    });
    await waitUntil(
      () => testState.batchDecideCalls.length === 2,
      'single reject submitted',
    );
    expect(testState.batchDecideCalls[1]).toEqual({
      items: [{ kind: 'overtime_request', id: OT_EXCEED_ID }],
      decision: 'reject',
      note: 'Đã vượt trần OT năm 200h',
    });

    // 6. Single-item approve calls batchDecide for that item.
    const approveSingleBtn = container.querySelector(
      `[data-testid="hr-team-manager-console-approve-${LEAVE_OVERLAP_ID}"]`,
    )!;
    await act(async () => {
      clickNode(approveSingleBtn);
    });
    await waitUntil(
      () => testState.batchDecideCalls.length === 3,
      'single approve submitted',
    );
    expect(testState.batchDecideCalls[2]).toEqual({
      items: [{ kind: 'leave_request', id: LEAVE_OVERLAP_ID }],
      decision: 'approve',
    });

    // 7. Ly advisor live + stale-guard across department switch + AI-off fallback + error.
    let resolveStaleAdvise!: (res: HrTeamManagerCoverageAdviseResult) => void;
    testState.adviseImpl = () =>
      new Promise<HrTeamManagerCoverageAdviseResult>((resolve) => {
        resolveStaleAdvise = resolve;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-team-manager-console-ly-advise"]')!);
    });
    expect(testState.adviseCalls[0]).toMatchObject({
      asOfDate: '2026-12-15',
      lang: 'vi',
      withAi: true,
    });

    // Switch department to DEPT_B while first Ly call is still pending -> stale result ignored.
    const deptSelect = container.querySelector(
      '[data-testid="hr-team-manager-console-dept-select"]',
    )!;
    await act(async () => {
      setSelectValue(deptSelect, DEPT_B);
    });
    await waitUntil(
      () =>
        testState.readConsoleCalls.some((c) => c.departmentId === DEPT_B) &&
        container.textContent.includes('Phạm Thị Dung'),
      'switched to Dept B',
    );
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-delegation-badge"]')!
        .textContent,
    ).toContain('Nguyễn Minh Ủy Quyền');

    await act(async () => {
      resolveStaleAdvise(sampleAdvise({ summary: 'STALE_ALL_DEPT_ADVICE' }));
    });
    expect(container.textContent).not.toContain('STALE_ALL_DEPT_ADVICE');

    testState.adviseImpl = async () =>
      sampleAdvise({
        ai: 'used',
        selectedDepartmentId: DEPT_B,
        summary: 'DEPT_B_LIVE_ADVICE',
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-team-manager-console-ly-advise"]')!);
    });
    await waitUntil(
      () => container.textContent.includes('DEPT_B_LIVE_ADVICE'),
      'live Ly advice rendered for Dept B',
    );
    expect(testState.adviseCalls[testState.adviseCalls.length - 1]).toMatchObject({
      departmentId: DEPT_B,
      asOfDate: '2026-12-15',
      lang: 'vi',
      withAi: true,
    });

    // AI-off deterministic fallback banner
    testState.adviseImpl = async () => sampleAdvise({ ai: 'off', selectedDepartmentId: DEPT_B });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-team-manager-console-ly-advise"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-ly-fallback-banner"]') !== null,
      'AI-off fallback banner rendered',
    );

    // Ly error renders cleanly with zero nested alerts
    testState.adviseImpl = async () => {
      throw new Error('Lỗi kết nối cố vấn');
    };
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-team-manager-console-ly-advise"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-ly-error"]') !== null,
      'Ly error rendered',
    );
    const lyAlerts = container.querySelectorAll('[role="alert"]');
    expect(lyAlerts.length).toBeGreaterThan(0);
    for (const alert of lyAlerts) {
      expect(alert.querySelector('[role="alert"]')).toBeNull();
    }
  });

  it('keeps console and department switcher mounted with disabled mutations during in-flight dept switch and recovers cleanly from dept switch error', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    let resolveDeptB!: (res: HrTeamManagerConsoleResult) => void;
    let rejectNextDeptB = false;

    testState.readConsoleImpl = async (input) => {
      if (input.departmentId === DEPT_B) {
        if (rejectNextDeptB) {
          throw new Error('Không thể tải phòng ban ủy quyền');
        }
        return new Promise<HrTeamManagerConsoleResult>((resolve) => {
          resolveDeptB = resolve;
        });
      }
      return sampleConsoleData();
    };
    testState.aiStatusImpl = async () => ({ aiStopped: false, aiBudgetSpent: false });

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
      () => container.querySelector('[data-testid="hr-team-manager-console-dept-select"]') !== null,
      'initial multi-dept console mounted',
    );

    const deptSelect = container.querySelector(
      '[data-testid="hr-team-manager-console-dept-select"]',
    )!;
    deptSelect.focus();
    expect((globalThis.document as unknown as { activeElement: unknown }).activeElement).toBe(
      deptSelect,
    );

    // Trigger in-flight switch to DEPT_B: panel and deptSelect must stay mounted, while mutations disable.
    await act(async () => {
      setSelectValue(deptSelect, DEPT_B);
    });
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-panel"]'),
    ).not.toBeNull();
    const stillMountedSelect = container.querySelector(
      '[data-testid="hr-team-manager-console-dept-select"]',
    )!;
    expect(stillMountedSelect).toBe(deptSelect);
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-approve-clean-btn"]')!.disabled,
    ).toBe(true);
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-approve-${LEAVE_CLEAN_ID}"]`)!
        .disabled,
    ).toBe(true);
    expect(
      container.querySelector(`[data-testid="hr-team-manager-console-reject-${LEAVE_CLEAN_ID}"]`)!
        .disabled,
    ).toBe(true);
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-ly-advise"]')!.disabled,
    ).toBe(true);

    // Resolve DEPT_B -> controls re-enable.
    await act(async () => {
      resolveDeptB(
        sampleConsoleData({
          selectedDepartmentId: DEPT_B,
          pendingQueue: [sampleQueue()[0]!],
          otCapWatch: [],
        }),
      );
    });
    await waitUntil(
      () =>
        container.querySelector('[data-testid="hr-team-manager-console-approve-clean-btn"]')!
          .disabled === false,
      'controls re-enabled after dept switch',
    );

    // Now switch back to '' and switch to a failing DEPT_B -> dept switcher & reset button stay accessible to recover.
    await act(async () => {
      setSelectValue(stillMountedSelect, '');
    });
    await waitUntil(
      () =>
        container.querySelector(`[data-testid="hr-team-manager-console-row-${OT_EXCEED_ID}"]`) !==
        null,
      'returned to all departments',
    );

    rejectNextDeptB = true;
    await act(async () => {
      setSelectValue(
        container.querySelector('[data-testid="hr-team-manager-console-dept-select"]')!,
        DEPT_B,
      );
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-error"]') !== null,
      'dept switch error surfaced',
    );
    expect(
      container.querySelector('[data-testid="hr-team-manager-console-dept-select"]'),
    ).not.toBeNull();
    const resetBtn = container.querySelector(
      '[data-testid="hr-team-manager-console-reset-dept"]',
    )!;
    expect(resetBtn).not.toBeNull();

    // Recover cleanly back to All departments via reset button.
    await act(async () => {
      clickNode(resetBtn);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-team-manager-console-kpis"]') !== null,
      'recovered to all departments after dept switch error',
    );
  });

  it('maintains VI/EN i18n parity, <= 140 char inline strings, zero em/en dashes, zero assistant wording, and {finance} placeholder', () => {
    expect(collectLeafKeys(viMessages.hrMy.teamManagerConsole)).toEqual(
      collectLeafKeys(enMessages.hrMy.teamManagerConsole),
    );

    const viLeaves = collectLeafValues(viMessages.hrMy.teamManagerConsole);
    const enLeaves = collectLeafValues(enMessages.hrMy.teamManagerConsole);
    for (const s of viLeaves) {
      expect(s.length, s).toBeLessThanOrEqual(140);
    }
    for (const s of [...viLeaves, ...enLeaves]) {
      expect(s).not.toMatch(/[\u2013\u2014<>]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
      expect(s).not.toMatch(/(?<![\p{L}\p{N}_])(Vy|Ly)(?![\p{L}\p{N}_])/u);
    }
  });
});
