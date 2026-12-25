// SPDX-License-Identifier: AGPL-3.0-only
// Stage 44 S44-3 (#12705, docs/plan/payroll.md Section 46) unit tests:
// 1-Click Leave Request Drawer, Visual Team OOO Calendar, Inline 1-Click Approval Popover,
// Global (ludy.so) BHXH suppression, Ly 4 deterministic checks + optional brief,
// #1210 Vy-only guard, sanitized RFC 5545 .ics export, and Vy watch deep-links.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  useContext,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrSelfLeavePreviewResult,
  HrTeamLeaveCalendarAiStatusResult,
  HrTeamLeaveCalendarBriefResult,
  HrTeamLeaveCalendarEntry,
  HrTeamLeaveCalendarReadResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  calls: [] as Array<{ route: string; input: unknown }>,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toasts: [] as Array<{ message: string; variant?: string }>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children, ...rest }: { to: string; children?: ReactNode; [k: string]: unknown }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: state.currentOrg ?? 'demo-org' }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant?: string) => {
    state.toasts.push({ message, ...(variant ? { variant } : {}) });
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => state.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    state.currentOrg = slug;
  },
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  SheetContent: ({
    children,
    closeLabel: _closeLabel,
    side: _side,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    side?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

const PopoverMockCtx = createContext<{
  open: boolean;
  onOpenChange?: (next: boolean) => void;
}>({ open: false });

vi.mock('@ludy/ui/components/popover', () => ({
  Popover: ({
    open = false,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) => (
    <PopoverMockCtx.Provider value={{ open, ...(onOpenChange ? { onOpenChange } : {}) }}>
      <div>{children}</div>
    </PopoverMockCtx.Provider>
  ),
  PopoverTrigger: ({
    render,
    children,
    onClick,
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: () => void;
  }) => {
    const ctx = useContext(PopoverMockCtx);
    const handleClick = () => {
      onClick?.();
      ctx.onOpenChange?.(!ctx.open);
    };
    if (render) {
      return cloneElement(render, { onClick: handleClick }, children);
    }
    return (
      <button type="button" onClick={handleClick}>
        {children}
      </button>
    );
  },
  PopoverContent: ({
    children,
    align: _align,
    ...rest
  }: {
    children?: ReactNode;
    align?: string;
    [k: string]: unknown;
  }) => {
    const ctx = useContext(PopoverMockCtx);
    return ctx.open ? (
      <div role="dialog" {...rest}>
        {children}
      </div>
    ) : null;
  },
  PopoverTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h4 {...rest}>{children}</h4>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });

  const invokeMutation = (route: string, input: unknown) => {
    state.calls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };

  const node = (path: string[]): unknown =>
    new Proxy(
      (input?: unknown) => invokeMutation(path.join('.'), input),
      {
        get: (_t, prop: string) => {
          if (prop === 'queryOptions') {
            return (opts?: { input?: unknown }) => {
              const route = path.join('.');
              const input = opts?.input ?? {};
              return {
                queryKey: [...path, input],
                queryFn: () => {
                  state.calls.push({ route, input });
                  const handler = state.queryHandlers.get(route);
                  if (handler) return handler(input);
                  const cached = state.client.getQueryData([...path, input]);
                  if (cached !== undefined) return Promise.resolve(cached);
                  return Promise.reject(new Error(`no mock for ${route}`));
                },
              };
            };
          }
          if (prop === 'mutationOptions') {
            return (opts: Record<string, unknown> = {}) => ({
              ...opts,
              mutationFn: (vars: unknown) => invokeMutation(path.join('.'), vars),
            });
          }
          if (prop === 'key') return () => path;
          return node([...path, prop]);
        },
      },
    );

  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg: () => state.currentOrg,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const {
  buildLeaveCalendarIcs,
  escapeIcsText,
  foldIcsLine,
  nextLocalDateIso,
} = await import('../src/components/hr/hr-leave-calendar-ics.ts');
const {
  HrLeaveRequestDrawer,
  computeLeavePresetDates,
  isValidDrawerLeaveDays,
} = await import('../src/components/hr/HrLeaveRequestDrawer.tsx');
const {
  HrTeamLeaveCalendarPanel,
  buildCalendarGridDays,
  computeLeaveCalendarRange,
  filterLeaveCalendarEntries,
  isCleanBatchEligibleEntry,
  resolveLeaveCalendarDeepLink,
  selectCleanBatchEntries,
} = await import('../src/components/hr/HrTeamLeaveCalendarPanel.tsx');

const ORG_LE_ID = '00000000-0000-7000-8000-000000000001';
const DEPT_ENG_ID = '00000000-0000-7000-8000-000000000010';
const LOC_HCM_ID = '00000000-0000-7000-8000-000000000020';
const EMP_1_ID = '00000000-0000-7000-8000-000000000101';
const EMP_2_ID = '00000000-0000-7000-8000-000000000102';
const EMP_3_ID = '00000000-0000-7000-8000-000000000103';
const REQ_APPROVED_ID = '00000000-0000-7000-8000-000000000201';
const REQ_PENDING_L1_ID = '00000000-0000-7000-8000-000000000202';
const REQ_PENDING_CLEAN_ID = '00000000-0000-7000-8000-000000000203';
const REQ_SELF_PENDING_ID = '00000000-0000-7000-8000-000000000204';
const REQ_TRIP_ID = '00000000-0000-7000-8000-000000000205';

function renderSsr(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <I18nProvider>{element}</I18nProvider>
    </QueryClientProvider>,
  );
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function findAllByTestIdPrefix(node: FakeDomNode, prefix: string): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const val = node.getAttribute('data-testid');
  if (val && val.startsWith(prefix)) out.push(node);
  for (const child of node.childNodes) {
    out.push(...findAllByTestIdPrefix(child, prefix));
  }
  return out;
}

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    out.push(...collectStrings(v));
  }
  return out;
}

function samplePreview(overrides: Partial<HrSelfLeavePreviewResult> = {}): HrSelfLeavePreviewResult {
  return {
    startOn: '2026-04-29',
    endOn: '2026-04-30',
    kind: 'annual_leave',
    requestedDays: '1',
    effectiveWorkdays: 1,
    excludedHolidayCount: 1,
    compensatoryWorkdayCount: 0,
    holidaysInRange: [
      {
        date: '2026-04-30',
        name: 'Ngày Giải phóng miền Nam',
        kind: 'holiday',
        isPaid: true,
        source: 'statutory',
        overrideId: null,
      },
    ],
    balancePreview: {
      beforeDays: '10',
      afterDays: '9',
      carryoverUsedDays: '1',
      compOffBeforeHours: '8',
      compOffAfterHours: '8',
      exceedsBalance: false,
    },
    teamOverlap: {
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      activeHeadcount: 5,
      overlappingCount: 1,
      coveragePctBefore: 80,
      coveragePctAfter: 60,
      riskLevel: 'risk',
      overlappingMembers: [
        {
          employeeId: EMP_2_ID,
          employeeName: 'Trần Minh Bình',
          startOn: '2026-04-29',
          endOn: '2026-04-29',
          source: 'leave',
        },
      ],
    },
    payrollImpact: {
      localizationPack: 'vn',
      currency: 'VND',
      impactKind: 'paid_no_deduction',
      estimatedDeductionAmount: null,
      dailyRateBasis: null,
      attendanceBonusAtRisk: false,
      noteCode: 'paid_leave_no_deduction',
    },
    ...overrides,
  };
}

function sampleManagerCalendarData(
  overrides: Partial<HrTeamLeaveCalendarReadResult> = {},
): HrTeamLeaveCalendarReadResult {
  const entries: HrTeamLeaveCalendarEntry[] = [
    {
      id: REQ_APPROVED_ID,
      source: 'leave',
      legalEntityId: ORG_LE_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyễn Văn An',
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      workLocationId: LOC_HCM_ID,
      startOn: '2026-04-27',
      endOn: '2026-04-28',
      days: '2',
      status: 'approved',
      isSelf: false,
      kind: 'annual_leave',
      reason: 'Nghỉ phép gia đình',
      canAct: false,
      canApprove: false,
      canReject: false,
      canCancel: false,
      approvalStage: null,
      isSelfBlocked: false,
      coverageBeforePct: null,
      coverageAfterPct: null,
      teammateOverlaps: [],
    },
    {
      id: REQ_PENDING_L1_ID,
      source: 'leave',
      legalEntityId: ORG_LE_ID,
      employeeId: EMP_2_ID,
      employeeName: 'Trần Minh Bình',
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      workLocationId: LOC_HCM_ID,
      startOn: '2026-04-28',
      endOn: '2026-04-29',
      days: '2',
      status: 'pending_l1',
      isSelf: false,
      kind: 'sickness_bhxh',
      reason: 'Khám bệnh định kỳ',
      canAct: true,
      canApprove: true,
      canReject: true,
      canCancel: false,
      approvalStage: 'l1',
      isSelfBlocked: false,
      coverageBeforePct: 80,
      coverageAfterPct: 60,
      teammateOverlaps: [
        {
          requestId: REQ_APPROVED_ID,
          source: 'leave',
          employeeId: EMP_1_ID,
          employeeName: 'Nguyễn Văn An',
          startOn: '2026-04-27',
          endOn: '2026-04-28',
        },
      ],
    },
    {
      id: REQ_PENDING_CLEAN_ID,
      source: 'leave',
      legalEntityId: ORG_LE_ID,
      employeeId: EMP_3_ID,
      employeeName: 'Lê Thu Cúc',
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      workLocationId: LOC_HCM_ID,
      startOn: '2026-05-04',
      endOn: '2026-05-04',
      days: '1',
      status: 'pending_final',
      isSelf: false,
      kind: 'annual_leave',
      reason: 'Việc cá nhân',
      canAct: true,
      canApprove: true,
      canReject: true,
      canCancel: false,
      approvalStage: 'final',
      isSelfBlocked: false,
      coverageBeforePct: 100,
      coverageAfterPct: 80,
      teammateOverlaps: [],
    },
    {
      id: REQ_SELF_PENDING_ID,
      source: 'leave',
      legalEntityId: ORG_LE_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Quản Lý Tự Xin',
      departmentId: DEPT_ENG_ID,
      departmentName: 'Kỹ thuật',
      workLocationId: LOC_HCM_ID,
      startOn: '2026-05-05',
      endOn: '2026-05-05',
      days: '1',
      status: 'pending_l1',
      isSelf: true,
      kind: 'annual_leave',
      reason: 'Nghỉ cá nhân',
      canAct: false,
      canApprove: false,
      canReject: false,
      canCancel: true,
      approvalStage: 'l1',
      isSelfBlocked: true,
      coverageBeforePct: 100,
      coverageAfterPct: 80,
      teammateOverlaps: [],
    },
  ];

  return {
    viewerCapability: 'hr_admin',
    localizationPack: 'vn',
    startOn: '2026-04-27',
    endOn: '2026-05-10',
    viewMode: 'two_week',
    today: '2026-04-27',
    holidays: [
      {
        date: '2026-04-30',
        name: 'Ngày Giải phóng miền Nam',
        kind: 'holiday',
        isPaid: true,
        source: 'statutory',
        overrideId: null,
      },
      {
        date: '2026-05-02',
        name: 'Làm bù lễ 30/4',
        kind: 'compensatory_workday',
        isPaid: true,
        source: 'org_compensatory_workday',
        overrideId: '00000000-0000-7000-8000-000000000901',
      },
    ],
    whoIsOutToday: [
      {
        requestId: REQ_APPROVED_ID,
        source: 'leave',
        employeeId: EMP_1_ID,
        employeeName: 'Nguyễn Văn An',
        departmentId: DEPT_ENG_ID,
        departmentName: 'Kỹ thuật',
        startOn: '2026-04-27',
        endOn: '2026-04-28',
        days: '2',
        isSelf: false,
      },
    ],
    next14DaysStrip: [
      {
        date: '2026-04-27',
        activeHeadcount: 5,
        approvedCount: 1,
        pendingCount: 0,
        coveragePct: 80,
        projectedCoveragePct: 80,
        riskLevel: 'normal',
        isHoliday: false,
        isCompensatoryWorkday: false,
      },
      {
        date: '2026-04-28',
        activeHeadcount: 5,
        approvedCount: 1,
        pendingCount: 1,
        coveragePct: 80,
        projectedCoveragePct: 60,
        riskLevel: 'risk',
        isHoliday: false,
        isCompensatoryWorkday: false,
      },
      {
        date: '2026-04-30',
        activeHeadcount: 5,
        approvedCount: 0,
        pendingCount: 0,
        coveragePct: 100,
        projectedCoveragePct: 100,
        riskLevel: 'normal',
        isHoliday: true,
        isCompensatoryWorkday: false,
      },
    ],
    departments: [
      {
        id: DEPT_ENG_ID,
        legalEntityId: ORG_LE_ID,
        name: 'Kỹ thuật',
        code: 'ENG',
        activeHeadcount: 5,
        isManaged: true,
      },
    ],
    workLocations: [
      {
        id: LOC_HCM_ID,
        legalEntityId: ORG_LE_ID,
        name: 'Văn phòng TP.HCM',
        code: 'HCM',
      },
    ],
    entries,
    ...overrides,
  };
}

function sampleChecksResult(
  overrides: Partial<HrTeamLeaveCalendarBriefResult> = {},
): HrTeamLeaveCalendarBriefResult {
  return {
    viewerCapability: 'hr_admin',
    localizationPack: 'vn',
    startOn: '2026-04-27',
    endOn: '2026-05-10',
    checks: [
      {
        code: 'leave_department_coverage_drop',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['DEPT-1'],
        summaryVi: '1 ngày phòng ban xuống dưới 60% quân số khả dụng.',
        summaryEn: '1 day drops a department below 60% available coverage.',
      },
      {
        code: 'leave_pending_sla_overdue',
        severity: 'warn',
        count: 2,
        llmCost: 0,
        aliases: ['EMP-2'],
        summaryVi: '2 đơn chờ duyệt cần xử lý trước ngày nghỉ.',
        summaryEn: '2 pending requests need attention before start date.',
      },
      {
        code: 'leave_balance_or_carryover_risk',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Không phát hiện rủi ro vượt phép hoặc hết hạn phép tồn.',
        summaryEn: 'No excess balance or carryover expiry risks detected.',
      },
      {
        code: 'leave_vn_global_pack_guard',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Nhãn gói bản địa hóa nhất quán.',
        summaryEn: 'Localization pack labels are consistent.',
      },
    ],
    summary: 'Ưu tiên xử lý ngày 28/04 vì quân số Kỹ thuật giảm còn 60% nếu duyệt trùng.',
    highlights: ['Phòng Kỹ thuật có 1 ca trùng ngày 28/04.'],
    nextActions: ['Duyệt nhanh 1 đơn sạch ngày 04/05 và trao đổi lịch bàn giao ngày 28/04.'],
    deterministicSummary: 'Tóm tắt tất định: 1 cảnh báo quân số và 2 đơn chờ duyệt.',
    llmCost: 0,
    aiMode: 'not_requested',
    ai: { ok: false, reason: 'not_requested' },
    generatedAt: '2026-04-27T08:00:00Z',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

describe('HR Stage 44 S44-3: 1-Click Leave Drawer, Visual Team OOO Calendar & Inline Approval Popover (#12705)', () => {
  beforeEach(() => {
    state.currentOrg = 'demo-org';
    state.calls.length = 0;
    state.queryHandlers.clear();
    state.mutationHandlers.clear();
    state.toasts.length = 0;
    state.client.clear();
  });

  it('maintains deep VI/EN i18n parity, #1210 Vy-only compliance, and zero em/en dashes', () => {
    const viKeys = collectKeys(viMessages.hrTeam.leaveCalendar);
    const enKeys = collectKeys(enMessages.hrTeam.leaveCalendar);
    expect(viKeys).toEqual(enKeys);
    expect(collectKeys(viMessages.hrMy.leave.kindsGlobal)).toEqual(
      collectKeys(enMessages.hrMy.leave.kindsGlobal),
    );
    expect(viMessages.hrMy.leave.openDrawerBtn).toBeTruthy();
    expect(enMessages.hrMy.leave.openDrawerBtn).toBeTruthy();

    const allCopy = [
      ...collectStrings(viMessages.hrTeam.leaveCalendar),
      ...collectStrings(enMessages.hrTeam.leaveCalendar),
      ...collectStrings(viMessages.hrMy.leave.kindsGlobal),
      ...collectStrings(enMessages.hrMy.leave.kindsGlobal),
      viMessages.hrMy.leave.openDrawerBtn,
      enMessages.hrMy.leave.openDrawerBtn,
    ];

    for (const s of allCopy) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/\bLy\b|\bVy\b/);
      expect(s).not.toMatch(/Hỏi\s+(\{finance\}|Ly)|Ask\s+(\{finance\}|Ly)/i);
      expect(s).not.toMatch(/trợ\s+lý|\bassistant\b|chatbot/i);
    }

    // Global neutral leave kind labels and Global payroll policy note must never mention BHXH or Social insurance.
    for (const globalCopy of [
      ...collectStrings(viMessages.hrMy.leave.kindsGlobal),
      ...collectStrings(enMessages.hrMy.leave.kindsGlobal),
      viMessages.hrTeam.leaveCalendar.drawer.payrollNotes.global_statutory_or_unpaid_policy,
      enMessages.hrTeam.leaveCalendar.drawer.payrollNotes.global_statutory_or_unpaid_policy,
    ]) {
      expect(globalCopy).not.toMatch(/BHXH|bảo hiểm xã hội|social insurance/i);
    }

    // Static check on newly authored source files: SPDX header, zero em/en dashes, zero #1210 violations.
    const testDir = dirname(fileURLToPath(import.meta.url));
    const sourceFiles = [
      resolve(testDir, '../src/components/hr/hr-leave-calendar-ics.ts'),
      resolve(testDir, '../src/components/hr/HrLeaveRequestDrawer.tsx'),
      resolve(testDir, '../src/components/hr/HrTeamLeaveCalendarPanel.tsx'),
    ];
    for (const filePath of sourceFiles) {
      const content = readFileSync(filePath, 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(content).not.toMatch(/[\u2013\u2014]/);
      expect(content).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
    }
  });

  it('builds sanitized RFC 5545 .ics export with exclusive DTEND, approved-only filter, and zero PII/reason/kind leakage', () => {
    expect(escapeIcsText('A, B; C\\D\nLine2')).toBe('A\\, B\\; C\\\\D\\nLine2');
    expect(nextLocalDateIso('2026-04-30')).toBe('2026-05-01');
    expect(nextLocalDateIso('2026-12-31')).toBe('2027-01-01');

    const folded = foldIcsLine(`SUMMARY:${'Nguyễn Văn Trường An '.repeat(5)}`);
    const foldedLines = folded.split('\r\n');
    expect(foldedLines.length).toBeGreaterThan(1);
    const enc = new TextEncoder();
    for (const line of foldedLines) {
      expect(enc.encode(line).length).toBeLessThanOrEqual(75);
    }

    const entries: HrTeamLeaveCalendarEntry[] = [
      {
        ...sampleManagerCalendarData().entries[0]!,
        id: REQ_APPROVED_ID,
        employeeName: 'Nguyễn Văn An',
        startOn: '2026-04-27',
        endOn: '2026-04-30',
        status: 'approved',
        kind: 'sickness_bhxh',
        reason: 'PRIVATE_MEDICAL_DIAGNOSIS_BHXH_999',
      },
      {
        ...sampleManagerCalendarData().entries[0]!,
        id: REQ_TRIP_ID,
        source: 'trip',
        employeeName: 'Phạm Hải Đăng',
        startOn: '2026-05-01',
        endOn: '2026-05-02',
        status: 'approved',
        kind: null,
        reason: 'SECRET_CLIENT_DEAL_123',
      },
      {
        ...sampleManagerCalendarData().entries[1]!,
        id: REQ_PENDING_L1_ID,
        status: 'pending_l1',
        reason: 'PENDING_SHOULD_NOT_EXPORT',
      },
    ];

    const ics = buildLeaveCalendarIcs({
      entries,
      dtStamp: '20260427T080000Z',
      lang: 'en',
    });

    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics).toContain('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n');
    expect(ics).toContain('END:VCALENDAR\r\n');
    // Approved leave exported with exclusive DTEND (2026-04-30 -> 20260501) and neutral summary
    expect(ics).toContain('DTSTART;VALUE=DATE:20260427\r\nDTEND;VALUE=DATE:20260501\r\n');
    expect(ics).toContain('SUMMARY:Nguyễn Văn An - Out of office\r\n');
    // Approved business trip exported with neutral Business Trip summary
    expect(ics).toContain('DTSTART;VALUE=DATE:20260501\r\nDTEND;VALUE=DATE:20260503\r\n');
    expect(ics).toContain('SUMMARY:Phạm Hải Đăng - Business Trip\r\n');
    // Pending entry and all sensitive HR fields strictly absent
    expect(ics).not.toContain(REQ_PENDING_L1_ID);
    expect(ics).not.toContain('PENDING_SHOULD_NOT_EXPORT');
    expect(ics).not.toContain('PRIVATE_MEDICAL_DIAGNOSIS_BHXH_999');
    expect(ics).not.toContain('SECRET_CLIENT_DEAL_123');
    expect(ics).not.toContain('sickness_bhxh');
    expect(ics).not.toContain('BHXH');
  });

  it('computes deterministic quick presets (including month-boundary clamping) and validates leave days', () => {
    expect(computeLeavePresetDates('half_day', '2026-04-27')).toEqual({
      startOn: '2026-04-27',
      endOn: '2026-04-27',
      days: '0.5',
    });
    expect(computeLeavePresetDates('full_day', '2026-04-27')).toEqual({
      startOn: '2026-04-27',
      endOn: '2026-04-27',
      days: '1',
    });
    expect(computeLeavePresetDates('tomorrow', '2026-04-30')).toEqual({
      startOn: '2026-05-01',
      endOn: '2026-05-01',
      days: '1',
    });
    // Mid-month Mon-Fri (2026-05-06 is Wed -> next Mon 2026-05-11 to Fri 2026-05-15)
    expect(computeLeavePresetDates('next_mon_fri', '2026-05-06')).toEqual({
      startOn: '2026-05-11',
      endOn: '2026-05-15',
      days: '5',
    });
    // Month-boundary clamping: 2026-11-28 (Sat) -> next Mon 2026-11-30 clamped to 2026-11-30
    expect(computeLeavePresetDates('next_mon_fri', '2026-11-28')).toEqual({
      startOn: '2026-11-30',
      endOn: '2026-11-30',
      days: '1',
    });

    expect(isValidDrawerLeaveDays('annual_leave', '0.5')).toBe(true);
    expect(isValidDrawerLeaveDays('annual_leave', '0')).toBe(false);
    expect(isValidDrawerLeaveDays('unpaid_leave', '1.25')).toBe(false);
    expect(isValidDrawerLeaveDays('unpaid_leave', '1.5')).toBe(true);
  });

  it('renders HrLeaveRequestDrawer with live Smart Preview, presets, VN BHXH fields, and Global BHXH suppression', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    state.queryHandlers.set('hr.self.leave.preview', (rawInput) => {
      const i = rawInput as { startOn: string; endOn: string; kind: HrSelfLeavePreviewResult['kind']; days?: string };
      return Promise.resolve(
        samplePreview({
          startOn: i.startOn,
          endOn: i.endOn,
          kind: i.kind,
          requestedDays: i.days ?? '1',
        }),
      );
    });
    state.mutationHandlers.set('hr.self.leave.submit', () =>
      Promise.resolve({ requestId: REQ_SELF_PENDING_ID, status: 'pending_l1', days: '0.5' }),
    );

    try {
      // 1. VN org: presets, aria-live Smart Preview, and VN BHXH fields shown when sickness_bhxh selected
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrLeaveRequestDrawer
                open
                onOpenChange={vi.fn()}
                isGlobalOrg={false}
                todayIso="2026-04-29"
                previewDebounceMs={0}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const previewRegion = findByTestId(rootNode, 'hr-leave-drawer-preview');
      expect(previewRegion?.getAttribute('aria-live')).toBe('polite');
      expect(findByTestId(rootNode, 'hr-leave-preview-holidays-excluded')).not.toBeNull();
      expect(findByTestId(rootNode, 'hr-leave-preview-balance-pill')?.textContent).toContain('10');
      expect(findByTestId(rootNode, 'hr-leave-preview-balance-pill')?.textContent).toContain('9');
      expect(findByTestId(rootNode, 'hr-leave-preview-carryover-pill')).not.toBeNull();
      expect(findByTestId(rootNode, 'hr-leave-preview-overlap')?.textContent).toContain('60%');

      // Click Half day (0.5) preset
      const halfDayBtn = findByTestId(rootNode, 'hr-leave-preset-half_day');
      expect(halfDayBtn).not.toBeNull();
      await act(async () => {
        halfDayBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      const daysInput = findByTestId(rootNode, 'hr-leave-drawer-days');
      expect(daysInput?.value).toBe('0.5');

      // Select sickness_bhxh on VN org -> BHXH fields MUST appear
      const kindSelect = findByTestId(rootNode, 'hr-leave-drawer-kind');
      expect(kindSelect).not.toBeNull();
      await act(async () => {
        kindSelect!.value = 'sickness_bhxh';
        kindSelect!.dispatchEvent({ type: 'change', bubbles: true });
      });
      expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-fields')).not.toBeNull();

      // 2. Global (ludy.so) org: neutral Sick leave / Parental leave labels and ZERO BHXH fields
      state.queryHandlers.set('hr.self.leave.preview', (rawInput) => {
        const i = rawInput as { startOn: string; endOn: string; kind: HrSelfLeavePreviewResult['kind']; days?: string };
        return Promise.resolve(
          samplePreview({
            startOn: i.startOn,
            endOn: i.endOn,
            kind: i.kind,
            requestedDays: i.days ?? '0.5',
            payrollImpact: {
              localizationPack: 'global',
              currency: 'USD',
              impactKind: 'global_statutory_or_unpaid',
              estimatedDeductionAmount: null,
              dailyRateBasis: null,
              attendanceBonusAtRisk: false,
              noteCode: 'global_statutory_or_unpaid_policy',
            },
          }),
        );
      });

      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrLeaveRequestDrawer
                open
                onOpenChange={vi.fn()}
                isGlobalOrg
                todayIso="2026-04-29"
                previewDebounceMs={0}
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const globalKindSelect = findByTestId(rootNode, 'hr-leave-drawer-kind');
      expect(globalKindSelect?.textContent).toContain('Sick leave');
      expect(globalKindSelect?.textContent).toContain('Parental leave');
      expect(globalKindSelect?.textContent).not.toMatch(/BHXH|Social insurance/i);
      expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-fields')).toBeNull();
      expect(findByTestId(rootNode, 'hr-leave-drawer-bhxh-cert')).toBeNull();

      // Submit on Global org -> payload MUST omit hospitalDischargeOn & bhxhCertificateNo
      const form = container.querySelector('form') as unknown as FakeDomNode | null;
      expect(form).not.toBeNull();
      await act(async () => {
        form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      const submitCall = state.calls.find((c) => c.route === 'hr.self.leave.submit');
      expect(submitCall).toBeDefined();
      expect(submitCall?.input).not.toHaveProperty('hospitalDischargeOn');
      expect(submitCall?.input).not.toHaveProperty('bhxhCertificateNo');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('enforces staff_peer privacy (neutral OOO/Trip, zero reason/kind leakage) while allowing own 1-click Cancel', async () => {
    const peerData: HrTeamLeaveCalendarReadResult = {
      ...sampleManagerCalendarData(),
      viewerCapability: 'staff_peer',
      entries: [
        {
          ...sampleManagerCalendarData().entries[0]!,
          id: REQ_APPROVED_ID,
          employeeName: 'Nguyễn Văn An',
          status: 'approved',
          isSelf: false,
          kind: null,
          reason: null,
        },
        {
          ...sampleManagerCalendarData().entries[3]!,
          id: REQ_SELF_PENDING_ID,
          employeeName: 'Nhân Viên Hiện Tại',
          startOn: '2026-04-29',
          endOn: '2026-04-29',
          status: 'pending_l1',
          isSelf: true,
          kind: null,
          reason: null,
          canAct: true,
          canApprove: false,
          canReject: false,
          canCancel: true,
          isSelfBlocked: false,
        },
      ],
    };

    const range = computeLeaveCalendarRange('2026-04-27', 'two_week');
    state.client.setQueryData(
      [
        'hr',
        'team',
        'leaveCalendar',
        'read',
        { startOn: range.startOn, endOn: range.endOn, viewMode: 'two_week', includePending: true },
      ],
      peerData,
    );

    const html = renderSsr(<HrTeamLeaveCalendarPanel todayIso="2026-04-27" />, 'en');
    expect(html).toContain(enMessages.hrTeam.leaveCalendar.peerNeutralLeave);
    expect(html).not.toContain('hr-leave-calendar-ly-section');
    expect(html).not.toContain('hr-leave-calendar-batch-approve-btn');
    expect(html).not.toContain('hr-leave-calendar-status-filter');
    expect(html).not.toContain('hr-leave-calendar-location-filter');
    expect(html).not.toContain('Nghỉ phép gia đình');
    expect(html).not.toContain('BHXH');

    // Interactive peer own-cancel popover
    state.queryHandlers.set('hr.team.leaveCalendar.read', () => Promise.resolve(peerData));
    state.mutationHandlers.set('hr.self.leave.cancel', () => Promise.resolve({ ok: true }));

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      setActiveLocale('en');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrTeamLeaveCalendarPanel todayIso="2026-04-27" />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const ownPendingBar = findByTestId(
        rootNode,
        `hr-leave-calendar-pending-bar-${REQ_SELF_PENDING_ID}`,
      );
      expect(ownPendingBar).not.toBeNull();
      await act(async () => {
        ownPendingBar!.dispatchEvent({ type: 'click', bubbles: true });
      });

      const cancelBtn = findByTestId(
        rootNode,
        `hr-leave-calendar-cancel-own-${REQ_SELF_PENDING_ID}`,
      );
      expect(cancelBtn).not.toBeNull();
      await act(async () => {
        cancelBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      const cancelCall = state.calls.find((c) => c.route === 'hr.self.leave.cancel');
      expect(cancelCall).toEqual({
        route: 'hr.self.leave.cancel',
        input: { requestId: REQ_SELF_PENDING_ID },
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('renders Month/2-Week grid, holiday shading, Who is Out strip, Inline Approval Popover with coverage delta, Batch Approve Clean Requests, and Ly 4 checks + fallback brief', async () => {
    const managerData = sampleManagerCalendarData();
    const checksData = sampleChecksResult();
    const aiStatusData: HrTeamLeaveCalendarAiStatusResult = {
      aiStopped: false,
      aiBudgetSpent: true,
    };

    state.queryHandlers.set('hr.team.leaveCalendar.read', (input) => {
      const i = input as { viewMode?: 'two_week' | 'month'; startOn: string; endOn: string };
      return Promise.resolve({
        ...managerData,
        viewMode: i.viewMode ?? 'two_week',
        startOn: i.startOn,
        endOn: i.endOn,
      });
    });
    state.queryHandlers.set('hr.team.leaveCalendar.aiStatus', () => Promise.resolve(aiStatusData));
    state.queryHandlers.set('hr.team.leaveCalendar.brief', () => Promise.resolve(checksData));
    state.mutationHandlers.set('hr.leaveRequests.approveL1', () => Promise.resolve({ ok: true }));
    state.mutationHandlers.set('hr.approvals.batchDecide', () =>
      Promise.resolve({ processedCount: 1 }),
    );
    state.mutationHandlers.set('hr.team.leaveCalendar.brief', () =>
      Promise.resolve(
        sampleChecksResult({
          aiMode: 'over_budget',
          ai: { ok: false, reason: 'budget' },
        }),
      ),
    );

    // Verify clean-batch eligibility helper: REQ_PENDING_CLEAN_ID qualifies, overlapping/self-blocked do not
    expect(isCleanBatchEligibleEntry(managerData.entries[1]!)).toBe(false);
    expect(isCleanBatchEligibleEntry(managerData.entries[2]!)).toBe(true);
    expect(isCleanBatchEligibleEntry(managerData.entries[3]!)).toBe(false);
    // Cumulative guard: two pending requests in the same department on overlapping dates are BOTH excluded from clean batch
    const siblingOverlapA: HrTeamLeaveCalendarEntry = {
      ...managerData.entries[2]!,
      id: '00000000-0000-7000-8000-000000000291',
      startOn: '2026-05-06',
      endOn: '2026-05-06',
    };
    const siblingOverlapB: HrTeamLeaveCalendarEntry = {
      ...managerData.entries[2]!,
      id: '00000000-0000-7000-8000-000000000292',
      employeeId: EMP_2_ID,
      startOn: '2026-05-06',
      endOn: '2026-05-06',
    };
    expect(selectCleanBatchEntries([managerData.entries[2]!, siblingOverlapA, siblingOverlapB]).map((e) => e.id)).toEqual([
      REQ_PENDING_CLEAN_ID,
    ]);

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrTeamLeaveCalendarPanel todayIso="2026-04-27" />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;

      // Who is Out Today & Next 14 Days coverage strip
      expect(findByTestId(rootNode, 'hr-leave-calendar-who-is-out-today')?.textContent).toContain(
        'Nguyễn Văn An',
      );
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-strip-day-2026-04-28')?.getAttribute(
          'data-risk-level',
        ),
      ).toBe('risk');

      // Holiday & compensatory workday shading
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-day-2026-04-30')?.getAttribute(
          'data-holiday-kind',
        ),
      ).toBe('holiday');
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-day-2026-05-02')?.getAttribute(
          'data-holiday-kind',
        ),
      ).toBe('compensatory_workday');

      // 2-week grid has 14 day cells
      expect(findByTestId(rootNode, 'hr-leave-calendar-grid')?.getAttribute('data-view-mode')).toBe(
        'two_week',
      );
      expect(findAllByTestIdPrefix(rootNode, 'hr-leave-calendar-day-').length).toBe(14);

      // Ly 4 deterministic checks + AI budget notice
      expect(findByTestId(rootNode, 'hr-leave-calendar-ai-status-notice')).not.toBeNull();
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-check-leave_department_coverage_drop'),
      ).not.toBeNull();
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-check-leave_pending_sla_overdue'),
      ).not.toBeNull();
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-check-leave_balance_or_carryover_risk'),
      ).not.toBeNull();
      expect(
        findByTestId(rootNode, 'hr-leave-calendar-check-leave_vn_global_pack_guard'),
      ).not.toBeNull();

      // Trigger optional Ly brief -> renders deterministic fallback cleanly on over_budget
      const briefBtn = findByTestId(rootNode, 'hr-leave-calendar-ly-brief-btn');
      expect(briefBtn).not.toBeNull();
      await act(async () => {
        briefBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(findByTestId(rootNode, 'hr-leave-calendar-ly-fallback')).not.toBeNull();

      // Open Inline 1-Click Approval Popover on REQ_PENDING_L1_ID -> verifies before->after coverage % delta & approves L1
      const pendingBar = findByTestId(
        rootNode,
        `hr-leave-calendar-pending-bar-${REQ_PENDING_L1_ID}`,
      );
      expect(pendingBar).not.toBeNull();
      await act(async () => {
        pendingBar!.dispatchEvent({ type: 'click', bubbles: true });
      });
      const coverageDelta = findByTestId(
        rootNode,
        `hr-leave-calendar-coverage-delta-${REQ_PENDING_L1_ID}`,
      );
      expect(coverageDelta?.textContent).toContain('80%');
      expect(coverageDelta?.textContent).toContain('60%');

      const approveBtn = findByTestId(rootNode, `hr-leave-calendar-approve-${REQ_PENDING_L1_ID}`);
      expect(approveBtn).not.toBeNull();
      await act(async () => {
        approveBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(state.calls.find((c) => c.route === 'hr.leaveRequests.approveL1')).toEqual({
        route: 'hr.leaveRequests.approveL1',
        input: { requestId: REQ_PENDING_L1_ID },
      });

      // Open self-blocked bar -> no approve button, self-blocked alert shown, own Cancel available
      const selfBar = findByTestId(
        rootNode,
        `hr-leave-calendar-pending-bar-${REQ_SELF_PENDING_ID}`,
      );
      expect(selfBar).not.toBeNull();
      await act(async () => {
        selfBar!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(
        findByTestId(rootNode, `hr-leave-calendar-self-blocked-${REQ_SELF_PENDING_ID}`),
      ).not.toBeNull();
      expect(findByTestId(rootNode, `hr-leave-calendar-approve-${REQ_SELF_PENDING_ID}`)).toBeNull();
      expect(
        findByTestId(rootNode, `hr-leave-calendar-cancel-own-${REQ_SELF_PENDING_ID}`),
      ).not.toBeNull();

      // Batch Approve Clean Requests -> only sends REQ_PENDING_CLEAN_ID
      const batchBtn = findByTestId(rootNode, 'hr-leave-calendar-batch-approve-btn');
      expect(batchBtn).not.toBeNull();
      await act(async () => {
        batchBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      const confirmBtn = findByTestId(rootNode, 'hr-leave-calendar-batch-confirm-btn');
      expect(confirmBtn).not.toBeNull();
      await act(async () => {
        confirmBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(state.calls.find((c) => c.route === 'hr.approvals.batchDecide')).toEqual({
        route: 'hr.approvals.batchDecide',
        input: {
          items: [{ kind: 'leave_request', id: REQ_PENDING_CLEAN_ID }],
          decision: 'approve',
        },
      });

      // Switch to Month view -> grid updates to full month cells (>= 28)
      const monthBtn = findByTestId(rootNode, 'hr-leave-calendar-view-month');
      expect(monthBtn).not.toBeNull();
      await act(async () => {
        monthBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(findByTestId(rootNode, 'hr-leave-calendar-grid')?.getAttribute('data-view-mode')).toBe(
        'month',
      );
      expect(findAllByTestIdPrefix(rootNode, 'hr-leave-calendar-day-').length).toBeGreaterThanOrEqual(
        28,
      );
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('honors ?view=leave-calendar and ?filter=overdue deep-links and overdue sorting', () => {
    expect(resolveLeaveCalendarDeepLink('?tab=approvals&view=leave-calendar')).toEqual({
      viewLeaveCalendar: true,
      filterOverdue: false,
    });
    expect(
      resolveLeaveCalendarDeepLink('?tab=approvals&view=leave-calendar&filter=overdue'),
    ).toEqual({
      viewLeaveCalendar: true,
      filterOverdue: true,
    });
    expect(resolveLeaveCalendarDeepLink('')).toEqual({
      viewLeaveCalendar: false,
      filterOverdue: false,
    });

    const data = sampleManagerCalendarData();
    const overdueEntries = filterLeaveCalendarEntries(data.entries, 'overdue', '2026-04-27');
    // Excludes approved entries, puts urgent (<= 3d) pending REQ_PENDING_L1_ID first
    expect(overdueEntries.every((e) => e.status !== 'approved')).toBe(true);
    expect(overdueEntries[0]?.id).toBe(REQ_PENDING_L1_ID);

    const monthRange = computeLeaveCalendarRange('2026-04-15', 'month');
    expect(monthRange.startOn).toBe('2026-04-01');
    expect(monthRange.endOn).toBe('2026-04-30');
    expect(buildCalendarGridDays(monthRange.gridStart, monthRange.gridEnd).length % 7).toBe(0);

    const twoWeekRange = computeLeaveCalendarRange('2026-04-27', 'two_week');
    state.client.setQueryData(
      [
        'hr',
        'team',
        'leaveCalendar',
        'read',
        {
          startOn: twoWeekRange.startOn,
          endOn: twoWeekRange.endOn,
          viewMode: 'two_week',
          includePending: true,
        },
      ],
      data,
    );

    const html = renderSsr(
      <HrTeamLeaveCalendarPanel todayIso="2026-04-27" initialFilter="overdue" />,
      'vi',
    );
    expect(html).toContain('data-testid="hr-leave-calendar-overdue-banner"');
  });

  it('skips Ly aiStatus and brief queries when an l1_manager filters to an unmanaged department', async () => {
    const unmanagedDeptId = '00000000-0000-7000-8000-000000000099';
    const l1Data = sampleManagerCalendarData({
      viewerCapability: 'l1_manager',
      departments: [
        ...sampleManagerCalendarData().departments,
        {
          id: unmanagedDeptId,
          legalEntityId: ORG_LE_ID,
          name: 'Kinh doanh',
          code: 'SALES',
          activeHeadcount: 4,
          isManaged: false,
        },
      ],
    });
    state.queryHandlers.set('hr.team.leaveCalendar.read', () => Promise.resolve(l1Data));
    state.queryHandlers.set('hr.team.leaveCalendar.aiStatus', () =>
      Promise.resolve({ aiStopped: false, aiBudgetSpent: false }),
    );
    state.queryHandlers.set('hr.team.leaveCalendar.brief', () => Promise.resolve(sampleChecksResult()));

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      setActiveLocale('vi');
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrTeamLeaveCalendarPanel todayIso="2026-04-27" departmentId={unmanagedDeptId} />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      expect(findByTestId(rootNode, 'hr-leave-calendar-ly-section')).toBeNull();
      expect(state.calls.some((c) => c.route === 'hr.team.leaveCalendar.aiStatus')).toBe(false);
      expect(state.calls.some((c) => c.route === 'hr.team.leaveCalendar.brief')).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });
});
