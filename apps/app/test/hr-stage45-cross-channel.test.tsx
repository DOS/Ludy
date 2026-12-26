// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-5 Part 2 (#12893, docs/plan/payroll.md Section 47): Web side of the cross-channel
// verification contract for the Exception-First Time, OT & Pre-Payroll Freeze Workbench.
// Pins shared Zod-validated 5-bucket contract & fixture parity across Web, Mobile, and Kernel,
// capability/role parity (admin, l1_manager, operational_delegate, branch_manager, viewer/staff),
// Global (ludy.so) Art. 107 / Art. 127 & timezone suppression, AI coworker Ly 4 deterministic
// llmCost: 0 checks + tainted/human-approval cues + accented/unaccented #1210 Vy-only guard,
// exact Vy watches & rollover &month=YYYY-MM deep-links pinned against modules/hr/src/today.ts
// and apps/mobile/src/screens/hr/ops-pulse-model.ts, >= 44px phone touch targets, semantic tokens,
// SPDX headers, zero em/en dashes, and vi/en i18n key & placeholder parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_ATTENDANCE_EXCEPTION_BUCKETS,
  HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS,
  HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
  HR_ATTENDANCE_WORKBENCH_SKIP_REASONS,
  localDateInTimeZone,
  localMonthInTimeZone,
  resolveOrgTimezone,
  zHrAttendanceExceptionWorkbenchAiStatusResult,
  zHrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  zHrAttendanceExceptionWorkbenchBriefResult,
  zHrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceExceptionWorkbenchAiStatusResult,
  type HrAttendanceExceptionWorkbenchBatchApproveCleanResult,
  type HrAttendanceExceptionWorkbenchBriefResult,
  type HrAttendanceExceptionWorkbenchItem,
  type HrAttendanceExceptionWorkbenchReadResult,
  type HrAttendanceListResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  HR_ATTENDANCE_WORKBENCH_WATCH_HREFS,
  hrAttendanceWorkbenchWatchHref,
  hrTodayWatchHref,
  safeHrHref,
} from '../src/lib/vy-hr-watches.ts';
import { safeTodayItemPath } from '../src/lib/vy-today.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  calls: [] as Array<{ route: string; input: unknown }>,
  queryHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toasts: [] as Array<{ message: string; variant?: string }>,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, unknown>;
    children?: ReactNode;
    [k: string]: unknown;
  }) => {
    const base = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    const qs = new URLSearchParams();
    if (search && typeof search === 'object') {
      for (const [k, v] of Object.entries(search)) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
    }
    const href = qs.toString() ? `${base}?${qs.toString()}` : base;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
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
    new Proxy((input?: unknown) => invokeMutation(path.join('.'), input), {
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
                return new Promise(() => undefined);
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
    });

  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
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
  HrAttendanceExceptionWorkbenchPanel,
  buildGuidedPayrollStep2Href,
  filterWorkbenchItems,
  formatTimeInTimeZone,
  resolveAttendanceWorkbenchDeepLink,
  selectCleanBatchWorkbenchItems,
} = await import('../src/components/hr/hr-attendance-exception-workbench.tsx');
const {
  HrTimesheetFreezePanel,
  isoToLocalDateTimeInTimeZone,
  localDateTimeInTimeZoneToIso,
} = await import('../src/components/hr-timesheet-freeze-panel.tsx');
const { HrAnnualOvertimeCapPanel } = await import(
  '../src/components/hr-stage11a-holiday-ot-panels.tsx'
);
const { HrAttendancePage } = await import('../src/routes/hr-attendance.tsx');

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');
const readRepo = (relPath: string) => readFileSync(join(REPO_ROOT, relPath), 'utf8');

const VY_ONLY_FORBIDDEN =
  /hỏi\s+ly|hoi\s+ly|ask\s+ly|trợ\s+lý\s+ly|tro\s+ly\s+ly|trợ\s+lý|tro\s+ly|ly\s+assistant|\bassistant\b|chatbot|chat\s+drawer/i;
const EM_OR_EN_DASH = /[\u2013\u2014]/;
const VN_ART_107_127_TERMS =
  /Art\.\s*107|Điều\s*107|Art\.\s*127|Điều\s*127|40h\/month|40g\/tháng|200h|300h|200g|300g/i;

const STAGE_45_WATCHES = [
  {
    id: 'hr-attendance-exceptions-pending',
    titleKey: 'attendanceExceptionsPending',
    baseHref: '/hr/attendance?view=exceptions',
    rolloverHref: '/hr/attendance?view=exceptions&month=2026-05',
    expectedEmissionsInTodayTs: 2,
    deepLinkBase: { viewExceptions: true, focusFreeze: false, month: null },
    deepLinkRollover: { viewExceptions: true, focusFreeze: false, month: '2026-05' },
  },
  {
    id: 'hr-attendance-pre-payroll-unfrozen',
    titleKey: 'attendancePrePayrollUnfrozen',
    baseHref: '/hr/attendance?view=exceptions&focus=freeze',
    rolloverHref: '/hr/attendance?view=exceptions&focus=freeze&month=2026-05',
    expectedEmissionsInTodayTs: 1,
    deepLinkBase: { viewExceptions: true, focusFreeze: true, month: null },
    deepLinkRollover: { viewExceptions: true, focusFreeze: true, month: '2026-05' },
  },
] as const;

const STAGE_45_WEB_FILES = [
  'apps/app/src/components/hr/hr-attendance-exception-workbench.tsx',
  'apps/app/src/components/hr-timesheet-freeze-panel.tsx',
  'apps/app/src/components/hr-stage11a-holiday-ot-panels.tsx',
  'apps/app/src/components/hr/HrGuidedPayrollWizard.tsx',
  'apps/app/src/routes/hr-attendance.tsx',
  'apps/app/src/lib/vy-hr-watches.ts',
  'apps/app/src/lib/vy-today.ts',
] as const;

// Canonical cross-channel fixture IDs aligned with apps/mobile/test/hr-stage45-cross-channel.test.ts.
const LE_ID = '00000000-0000-7000-8000-000000004501';
const DEPT_OPS_ID = '00000000-0000-7000-8000-000000004502';
const LOC_HCM_ID = '00000000-0000-7000-8000-000000004503';
const EMP_1_ID = '00000000-0000-7000-8000-000000004511';
const EMP_2_ID = '00000000-0000-7000-8000-000000004512';
const EMP_3_ID = '00000000-0000-7000-8000-000000004513';
const EMP_4_ID = '00000000-0000-7000-8000-000000004514';
const EMP_5_ID = '00000000-0000-7000-8000-000000004515';
const EMP_SELF_ID = '00000000-0000-7000-8000-000000004516';
const MISSING_LOG_ID = '00000000-0000-7000-8000-000000004521';
const KIOSK_PUNCH_ID = '00000000-0000-7000-8000-000000004522';
const CORR_CLEAN_ID = '00000000-0000-7000-8000-000000004523';
const OT_CLEAN_ID = '00000000-0000-7000-8000-000000004524';
const OT_CAP_ID = '00000000-0000-7000-8000-000000004525';
const OT_SELF_ID = '00000000-0000-7000-8000-000000004526';
const DISPUTE_ID = '00000000-0000-7000-8000-000000004527';
const PERIOD_ID = '00000000-0000-7000-8000-000000004531';
const RUN_ID = '00000000-0000-7000-8000-000000004541';

function leaves(value: unknown, path = ''): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, path === '' ? key : `${path}.${key}`),
  );
}

function extractPlaceholders(text: string): string[] {
  return Array.from(
    new Set([...text.matchAll(/\{([a-zA-Z0-9_]+)\s*(?=[,}])/g)].map((match) => match[1] ?? '')),
  )
    .filter((name) => name.length > 0)
    .sort();
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const indexes: number[] = [];
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    indexes.push(pos);
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return indexes;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function renderSsr(element: ReactElement, locale: 'vi' | 'en' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <I18nProvider>{element}</I18nProvider>
    </QueryClientProvider>,
  );
}

function makeItem(
  overrides: Partial<HrAttendanceExceptionWorkbenchItem>,
): HrAttendanceExceptionWorkbenchItem {
  return {
    id: `attendance_correction:${CORR_CLEAN_ID}`,
    bucket: 'attendance_correction',
    sourceId: CORR_CLEAN_ID,
    employeeId: EMP_3_ID,
    employeeName: 'Le Thu Cuc',
    departmentId: DEPT_OPS_ID,
    departmentName: 'Operations',
    workLocationId: LOC_HCM_ID,
    workLocationName: 'HQ Office',
    workDate: '2026-06-12',
    status: 'pending_l1',
    hours: null,
    canAct: true,
    isSelf: false,
    batchEligible: true,
    capRisk: false,
    capNearRisk: false,
    capRiskDetail: null,
    anomalyKind: null,
    correctionKind: 'missing_checkout',
    dayType: null,
    isNight: null,
    creditToCompOff: null,
    cleanMatch: null,
    missingCheckoutCount: null,
    checkedInAt: '2026-06-12T01:30:00.000Z',
    checkedOutAt: '2026-06-12T10:30:00.000Z',
    createdAt: '2026-06-12T11:00:00.000Z',
    ...overrides,
  };
}

function makeCanonicalWorkbenchRead(
  overrides: Partial<HrAttendanceExceptionWorkbenchReadResult> = {},
): HrAttendanceExceptionWorkbenchReadResult {
  const items: HrAttendanceExceptionWorkbenchItem[] = overrides.items ?? [
    makeItem({
      id: `missing_checkout:log:${MISSING_LOG_ID}`,
      bucket: 'missing_checkout',
      sourceId: MISSING_LOG_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyen Van An',
      workDate: '2026-06-15',
      status: 'missing_checkout',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      correctionKind: null,
      missingCheckoutCount: 1,
      checkedInAt: '2026-06-15T13:15:00.000Z',
      checkedOutAt: null,
    }),
    makeItem({
      id: `geofence_kiosk_anomaly:kiosk:${KIOSK_PUNCH_ID}`,
      bucket: 'geofence_kiosk_anomaly',
      sourceId: KIOSK_PUNCH_ID,
      employeeId: EMP_2_ID,
      employeeName: 'Tran Minh Binh',
      workDate: '2026-06-14',
      status: 'pending',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      anomalyKind: 'kiosk_offline_pending',
      correctionKind: null,
      checkedInAt: '2026-06-14T13:00:00.000Z',
      checkedOutAt: null,
    }),
    makeItem({
      id: `attendance_correction:${CORR_CLEAN_ID}`,
      bucket: 'attendance_correction',
      sourceId: CORR_CLEAN_ID,
      employeeId: EMP_3_ID,
      employeeName: 'Le Thu Cuc',
      workDate: '2026-06-12',
      status: 'pending_l1',
      canAct: true,
      isSelf: false,
      batchEligible: true,
      correctionKind: 'missing_checkout',
    }),
    makeItem({
      id: `pending_overtime:${OT_CLEAN_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CLEAN_ID,
      employeeId: EMP_4_ID,
      employeeName: 'Pham Gia Huy',
      workDate: '2026-06-11',
      status: 'pending_final',
      hours: '2.50',
      canAct: true,
      isSelf: false,
      batchEligible: true,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: true,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `pending_overtime:${OT_CAP_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CAP_ID,
      employeeId: EMP_5_ID,
      employeeName: 'Vo Thanh Dat',
      workDate: '2026-06-10',
      status: 'pending_final',
      hours: '4.00',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: true,
      capNearRisk: false,
      capRiskDetail: {
        exceedsDailyCombined12h: true,
        exceedsMonthly40h: true,
        nearMonthly40h: true,
        exceedsAnnualCap: false,
        nearAnnualCap: true,
        dailyCombinedHours: '12.50',
        monthlyOtHours: '42.00',
        annualOtHours: '185.00',
        annualCapHours: 200,
        warningCodes: ['DAILY_COMBINED_12H_EXCEEDED', 'MONTHLY_40H_EXCEEDED'],
      },
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: false,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `pending_overtime:${OT_SELF_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_SELF_ID,
      employeeId: EMP_SELF_ID,
      employeeName: 'Alex Morgan',
      workDate: '2026-06-09',
      status: 'pending_l1',
      hours: '1.50',
      canAct: false,
      isSelf: true,
      batchEligible: false,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: true,
      checkedInAt: null,
      checkedOutAt: null,
    }),
    makeItem({
      id: `timesheet_dispute:${DISPUTE_ID}`,
      bucket: 'timesheet_dispute',
      sourceId: DISPUTE_ID,
      employeeId: EMP_1_ID,
      employeeName: 'Nguyen Van An',
      workDate: '2026-06-30',
      status: 'disputed',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      correctionKind: null,
      missingCheckoutCount: 1,
      checkedInAt: null,
      checkedOutAt: null,
    }),
  ];

  return zHrAttendanceExceptionWorkbenchReadResult.parse({
    legalEntityId: LE_ID,
    month: '2026-06',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    localizationPack: 'vn',
    isGlobalPack: false,
    viewerCapability: 'admin',
    counts: {
      missing_checkout: 1,
      geofence_kiosk_anomaly: 1,
      attendance_correction: 1,
      pending_overtime: 3,
      timesheet_dispute: 1,
      total: items.length,
      cleanApprovableCount: items.filter((i) => i.batchEligible && i.canAct && !i.isSelf).length,
    },
    items,
    prePayrollReadiness: {
      blockerCount: 7,
      missingCheckoutCount: 1,
      geofenceKioskAnomalyCount: 1,
      pendingCorrectionCount: 1,
      pendingOvertimeCount: 3,
      disputedTimesheetCount: 1,
      unconfirmedTimesheetCount: 2,
      timesheetPeriodId: PERIOD_ID,
      timesheetStatus: 'published',
      timesheetLockedAt: null,
      payrollRunId: RUN_ID,
      payrollRunStatus: 'draft',
      canLockTimesheet: false,
    },
    ...overrides,
  });
}

function makeCanonicalBatchResult(): HrAttendanceExceptionWorkbenchBatchApproveCleanResult {
  return zHrAttendanceExceptionWorkbenchBatchApproveCleanResult.parse({
    legalEntityId: LE_ID,
    month: '2026-06',
    approvedCorrectionIds: [CORR_CLEAN_ID],
    approvedOvertimeIds: [OT_CLEAN_ID],
    skipped: [
      { kind: 'pending_overtime', id: OT_CAP_ID, reason: 'ot_cap_breach' },
      { kind: 'pending_overtime', id: OT_SELF_ID, reason: 'self_approval' },
    ],
  });
}

function makeCanonicalBriefResult(
  overrides: Partial<HrAttendanceExceptionWorkbenchBriefResult> = {},
): HrAttendanceExceptionWorkbenchBriefResult {
  return zHrAttendanceExceptionWorkbenchBriefResult.parse({
    legalEntityId: LE_ID,
    month: '2026-06',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    viewerCapability: 'admin',
    localizationPack: 'vn',
    isGlobalPack: false,
    checks: [
      {
        code: 'attendance_missing_checkout_unclosed',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 lượt thiếu giờ ra chưa đóng.',
        summaryEn: '1 unclosed missing check-out.',
      },
      {
        code: 'attendance_kiosk_geofence_anomaly_pending',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E2'],
        summaryVi: '1 chấm công kiosk ngoại tuyến chờ duyệt.',
        summaryEn: '1 pending offline kiosk punch.',
      },
      {
        code: 'attendance_ot_pending_or_cap_risk',
        severity: 'warn',
        count: 3,
        llmCost: 0,
        aliases: ['E4', 'E5'],
        summaryVi: '3 đơn OT chờ duyệt, trong đó có 1 cảnh báo trần giờ.',
        summaryEn: '3 pending overtime requests including 1 cap warning.',
      },
      {
        code: 'attendance_timesheet_dispute_blocking_payroll',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 khiếu nại bảng công đang chặn khóa công.',
        summaryEn: '1 timesheet dispute blocking payroll freeze.',
      },
    ],
    summary: 'Deterministic summary: 7 blockers remain before freezing 2026-06.',
    highlights: ['E1 has 1 missing check-out and 1 open timesheet dispute.'],
    nextActions: ['Batch approve 2 clean items, then resolve remaining blockers.'],
    deterministicSummary: 'Deterministic summary: 7 blockers remain before freezing 2026-06.',
    llmCost: 0,
    aiMode: 'not_requested',
    ai: { ok: false, reason: 'not_requested' },
    generatedAt: '2026-06-15T12:00:00.000Z',
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  });
}

function makeAttendanceList(month: string): HrAttendanceListResult {
  return {
    month,
    today: `${month}-18`,
    legalEntityId: LE_ID,
    logs: [],
    anomalies: [],
    qrConfig: { configured: false, activeConfigId: null, legalEntityId: LE_ID, rotatedAt: null },
    geofences: [],
  };
}

beforeEach(() => {
  state.client.clear();
  state.currentOrg = 'demo-org';
  state.calls.length = 0;
  state.queryHandlers.clear();
  state.mutationHandlers.clear();
  state.toasts.length = 0;
});

describe('Stage 45 S45-5 Part 2: Web cross-channel verification (#12893)', () => {
  it('validates shared Zod 5-bucket contract, pre-payroll readiness, batch_approve_clean, and Mobile model parity', async () => {
    const mobileModelSrc = readRepo('apps/mobile/src/screens/hr/attendance-workbench-model.ts');
    for (const bucket of HR_ATTENDANCE_EXCEPTION_BUCKETS) {
      expect(mobileModelSrc, `mobile bucket ${bucket}`).toContain(`'${bucket}'`);
    }
    for (const code of HR_ATTENDANCE_WORKBENCH_CHECK_CODES) {
      expect(mobileModelSrc, `mobile check ${code}`).toContain(`'${code}'`);
    }
    expect(mobileModelSrc).toContain(
      `HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS = ${HR_ATTENDANCE_WORKBENCH_BATCH_MAX_ITEMS}`,
    );

    const readPayload = makeCanonicalWorkbenchRead();
    const batchPayload = makeCanonicalBatchResult();
    const aiStatusPayload: HrAttendanceExceptionWorkbenchAiStatusResult =
      zHrAttendanceExceptionWorkbenchAiStatusResult.parse({
        aiStopped: false,
        aiBudgetSpent: false,
      });
    const checksPayload = makeCanonicalBriefResult();

    // Every contract skip reason has a non-empty en + vi i18n label.
    for (const reason of HR_ATTENDANCE_WORKBENCH_SKIP_REASONS) {
      expect(enMessages.hrAttendance.exceptionWorkbench.batch.skipReasons[reason].trim()).not.toBe('');
      expect(viMessages.hrAttendance.exceptionWorkbench.batch.skipReasons[reason].trim()).not.toBe('');
    }

    // Pure selection excludes isSelf, capRisk, missing_checkout, geofence_kiosk_anomaly, timesheet_dispute.
    expect(selectCleanBatchWorkbenchItems(readPayload.items)).toEqual({
      correctionIds: [CORR_CLEAN_ID],
      overtimeIds: [OT_CLEAN_ID],
      total: 2,
    });
    for (const bucket of HR_ATTENDANCE_EXCEPTION_BUCKETS) {
      const subset = filterWorkbenchItems(readPayload.items, bucket, '');
      expect(subset.length, `bucket ${bucket}`).toBe(readPayload.counts[bucket]);
      expect(subset.every((it) => it.bucket === bucket), `bucket ${bucket} match`).toBe(true);
    }

    // Interactive render across all 5 buckets + batch_approve_clean feedback.
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', () =>
      Promise.resolve(readPayload),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', () =>
      Promise.resolve(aiStatusPayload),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', () =>
      Promise.resolve(checksPayload),
    );
    state.mutationHandlers.set('hr.attendance.exceptionWorkbench.batchApproveClean', () =>
      Promise.resolve(batchPayload),
    );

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
              <HrAttendanceExceptionWorkbenchPanel
                slug="demo-org"
                legalEntityId={LE_ID}
                month="2026-06"
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      await waitUntil(
        () => findByTestId(rootNode, 'hr-workbench-pills') !== null,
        'workbench pills mounted',
      );

      for (const bucket of HR_ATTENDANCE_EXCEPTION_BUCKETS) {
        const pill = findByTestId(rootNode, `hr-workbench-pill-${bucket}`);
        expect(pill, `pill ${bucket}`).not.toBeNull();
        expect(pill?.textContent).toContain(String(readPayload.counts[bucket]));
        await act(async () => {
          clickNode(pill!);
        });
        expect(pill?.getAttribute('aria-pressed')).toBe('true');
      }

      await act(async () => {
        clickNode(findByTestId(rootNode, 'hr-workbench-pill-all')!);
      });

      // Handoff strip displays exact pre-payroll readiness blocker count and timesheet status.
      expect(findByTestId(rootNode, 'hr-workbench-blocker-count')?.textContent).toContain('7');
      expect(findByTestId(rootNode, 'hr-workbench-timesheet-status')?.textContent).toContain(
        'Open for sign-off',
      );

      // Batch approve clean submits only clean eligible IDs and renders approved + per-reason skipped counts.
      const batchBtn = findByTestId(rootNode, 'hr-workbench-batch-approve-btn');
      expect(batchBtn).not.toBeNull();
      await act(async () => {
        clickNode(batchBtn!);
      });
      const confirmBtn = findByTestId(rootNode, 'hr-workbench-batch-confirm-btn');
      expect(confirmBtn).not.toBeNull();
      await act(async () => {
        clickNode(confirmBtn!);
      });

      await waitUntil(
        () => findByTestId(rootNode, 'hr-workbench-batch-result') !== null,
        'batch result alert visible',
      );
      const batchCall = state.calls.find(
        (c) => c.route === 'hr.attendance.exceptionWorkbench.batchApproveClean',
      );
      expect(batchCall?.input).toEqual({
        month: '2026-06',
        legalEntityId: LE_ID,
        correctionIds: [CORR_CLEAN_ID],
        overtimeIds: [OT_CLEAN_ID],
      });
      const batchAlertText = findByTestId(rootNode, 'hr-workbench-batch-result')?.textContent ?? '';
      expect(batchAlertText).toContain('1 correction(s) and 1 overtime request(s); skipped 2 item(s)');
      expect(batchAlertText).toContain('Exceeds VN Labor Code Art. 107 OT cap');
      expect(batchAlertText).toContain('Self-approval blocked');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('enforces capability & role parity across admin, l1_manager, operational_delegate, branch_manager, and viewer/staff', () => {
    // 1. admin: batch approve, inline actions, lock timesheet, and Guided Payroll Step 2 link all visible.
    const adminPayload = makeCanonicalWorkbenchRead({ viewerCapability: 'admin' });
    state.client.setQueryData(
      ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-06', legalEntityId: LE_ID }],
      adminPayload,
    );
    const adminHtml = renderSsr(
      <HrAttendanceExceptionWorkbenchPanel slug="demo-org" legalEntityId={LE_ID} month="2026-06" />,
      'en',
    );
    expect(adminHtml).toContain('data-testid="hr-workbench-batch-approve-btn"');
    expect(adminHtml).toContain(`data-testid="hr-workbench-approve-attendance_correction:${CORR_CLEAN_ID}"`);
    expect(adminHtml).toContain(`data-testid="hr-workbench-self-badge-pending_overtime:${OT_SELF_ID}"`);
    expect(adminHtml).not.toContain(`data-testid="hr-workbench-approve-pending_overtime:${OT_SELF_ID}"`);
    expect(adminHtml).toContain('data-testid="hr-workbench-lock-timesheet-btn"');
    expect(adminHtml).toContain('data-testid="hr-workbench-open-payroll-btn"');

    // 2. l1_manager and operational_delegate: scoped batch approve + inline approve/reject + self-approval gated,
    //    NEVER allowed to publish/lock timesheet or open Guided Payroll Step 2.
    for (const capability of ['l1_manager', 'operational_delegate'] as const) {
      state.client.clear();
      const scopedItems = [
        makeItem({
          id: `attendance_correction:${CORR_CLEAN_ID}`,
          bucket: 'attendance_correction',
          sourceId: CORR_CLEAN_ID,
          status: 'pending_l1',
          canAct: true,
          isSelf: false,
          batchEligible: true,
        }),
        makeItem({
          id: `pending_overtime:${OT_SELF_ID}`,
          bucket: 'pending_overtime',
          sourceId: OT_SELF_ID,
          employeeId: EMP_SELF_ID,
          employeeName: 'Alex Morgan',
          status: 'pending_l1',
          hours: '1.50',
          canAct: false,
          isSelf: true,
          batchEligible: false,
        }),
      ];
      const payload = makeCanonicalWorkbenchRead({
        viewerCapability: capability,
        items: scopedItems,
        counts: {
          missing_checkout: 0,
          geofence_kiosk_anomaly: 0,
          attendance_correction: 1,
          pending_overtime: 1,
          timesheet_dispute: 0,
          total: 2,
          cleanApprovableCount: 1,
        },
        prePayrollReadiness: {
          blockerCount: 2,
          missingCheckoutCount: 0,
          geofenceKioskAnomalyCount: 0,
          pendingCorrectionCount: 1,
          pendingOvertimeCount: 1,
          disputedTimesheetCount: 0,
          unconfirmedTimesheetCount: 0,
          timesheetPeriodId: PERIOD_ID,
          timesheetStatus: 'published',
          timesheetLockedAt: null,
          payrollRunId: RUN_ID,
          payrollRunStatus: 'draft',
          canLockTimesheet: false,
        },
      });
      state.client.setQueryData(
        ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-06', legalEntityId: LE_ID }],
        payload,
      );
      const html = renderSsr(
        <HrAttendanceExceptionWorkbenchPanel slug="demo-org" legalEntityId={LE_ID} month="2026-06" />,
        'en',
      );
      expect(html, `${capability} batch`).toContain('data-testid="hr-workbench-batch-approve-btn"');
      expect(html, `${capability} self blocked`).toContain(
        `data-testid="hr-workbench-self-badge-pending_overtime:${OT_SELF_ID}"`,
      );
      expect(html, `${capability} no self approve`).not.toContain(
        `data-testid="hr-workbench-approve-pending_overtime:${OT_SELF_ID}"`,
      );
      expect(html, `${capability} no publish`).not.toContain('hr-workbench-publish-timesheet-btn');
      expect(html, `${capability} no lock`).not.toContain('hr-workbench-lock-timesheet-btn');
      expect(html, `${capability} no payroll handoff`).not.toContain('hr-workbench-open-payroll-btn');
    }

    // 3. branch_manager: server sets batchEligible: false / canAct: false on corrections & OT
    //    (Web gates batch approve on cleanBatch.total > 0 from server-computed batchEligible, while
    //    Mobile additionally enforces client-side canRunWorkbenchBatchApprove('branch_manager') === false);
    //    publish/lock timesheet and Guided Payroll Step 2 are admin-only and never rendered.
    state.client.clear();
    const branchPayload = makeCanonicalWorkbenchRead({
      viewerCapability: 'branch_manager',
      items: [
        makeItem({
          id: `geofence_kiosk_anomaly:kiosk:${KIOSK_PUNCH_ID}`,
          bucket: 'geofence_kiosk_anomaly',
          sourceId: KIOSK_PUNCH_ID,
          status: 'pending',
          canAct: true,
          isSelf: false,
          batchEligible: false,
          anomalyKind: 'kiosk_offline_pending',
          correctionKind: null,
        }),
        makeItem({
          id: `attendance_correction:${CORR_CLEAN_ID}`,
          bucket: 'attendance_correction',
          sourceId: CORR_CLEAN_ID,
          status: 'pending_l1',
          canAct: false,
          isSelf: false,
          batchEligible: false,
        }),
      ],
      counts: {
        missing_checkout: 0,
        geofence_kiosk_anomaly: 1,
        attendance_correction: 1,
        pending_overtime: 0,
        timesheet_dispute: 0,
        total: 2,
        cleanApprovableCount: 0,
      },
      prePayrollReadiness: {
        blockerCount: 2,
        missingCheckoutCount: 0,
        geofenceKioskAnomalyCount: 1,
        pendingCorrectionCount: 1,
        pendingOvertimeCount: 0,
        disputedTimesheetCount: 0,
        unconfirmedTimesheetCount: 0,
        timesheetPeriodId: PERIOD_ID,
        timesheetStatus: 'published',
        timesheetLockedAt: null,
        payrollRunId: null,
        payrollRunStatus: 'none',
        canLockTimesheet: false,
      },
    });
    state.client.setQueryData(
      ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-06', legalEntityId: LE_ID }],
      branchPayload,
    );
    const branchHtml = renderSsr(
      <HrAttendanceExceptionWorkbenchPanel slug="demo-org" legalEntityId={LE_ID} month="2026-06" />,
      'en',
    );
    expect(branchHtml).not.toContain('hr-workbench-batch-approve-btn');
    expect(branchHtml).not.toContain('hr-workbench-publish-timesheet-btn');
    expect(branchHtml).not.toContain('hr-workbench-lock-timesheet-btn');
    expect(branchHtml).not.toContain('hr-workbench-open-payroll-btn');

    // 4. viewer / staff (member without management scope): denied on /hr/attendance.
    for (const role of ['viewer', 'member'] as const) {
      state.client.clear();
      state.currentOrg = 'demo-org';
      state.client.setQueryData(['me', 'get', {}], {
        userId: EMP_SELF_ID,
        orgs: [{ slug: 'demo-org', role }],
      });
      const deniedHtml = renderSsr(<HrAttendancePage />, 'en');
      expect(deniedHtml, `${role} forbidden`).toContain('data-testid="hr-attendance-forbidden"');
      expect(deniedHtml, `${role} no workbench`).not.toContain('hr-attendance-exception-workbench');
      expect(deniedHtml, `${role} no batch`).not.toContain('hr-workbench-batch-approve-btn');
    }
  });

  it('suppresses VN Labor Code Art. 107 / Art. 127 copy on Global (ludy.so) and uses org IANA timezones without +07:00', () => {
    // 1. Canonical contract timezone resolution never hardcodes Asia/Ho_Chi_Minh for Global orgs.
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'US' })).toBe(
      'America/New_York',
    );
    expect(resolveOrgTimezone({ localizationPack: 'global', countryCode: 'XX' })).toBe('UTC');
    expect(resolveOrgTimezone({ localizationPack: 'vn', countryCode: 'VN' })).toBe(
      'Asia/Ho_Chi_Minh',
    );

    // 2. UTC midnight rollover boundary differs cleanly between America/New_York, UTC, and Asia/Ho_Chi_Minh.
    const boundary = new Date('2026-07-01T01:30:00.000Z');
    expect(localDateInTimeZone(boundary, 'America/New_York')).toBe('2026-06-30');
    expect(localMonthInTimeZone(boundary, 'America/New_York')).toBe('2026-06');
    expect(localDateInTimeZone(boundary, 'UTC')).toBe('2026-07-01');
    expect(localMonthInTimeZone(boundary, 'UTC')).toBe('2026-07');
    expect(formatTimeInTimeZone('2026-07-01T01:30:00.000Z', 'America/New_York')).toBe('21:30');
    expect(formatTimeInTimeZone('2026-07-01T01:30:00.000Z', 'UTC')).toBe('01:30');
    expect(isoToLocalDateTimeInTimeZone('2026-07-01T01:30:00.000Z', 'America/New_York')).toBe(
      '2026-06-30T21:30',
    );
    expect(localDateTimeInTimeZoneToIso('2026-06-30T21:30', 'America/New_York')).toBe(
      '2026-07-01T01:30:00.000Z',
    );
    expect(localDateTimeInTimeZoneToIso('2026-07-01T01:30', 'UTC')).toBe(
      '2026-07-01T01:30:00.000Z',
    );

    // 3. Global workbench suppresses Art. 107 cap badges even if an item carried capRiskDetail.
    for (const tz of ['America/New_York', 'UTC'] as const) {
      state.client.clear();
      const globalWb = makeCanonicalWorkbenchRead({
        orgTimezone: tz,
        localizationPack: 'global',
        isGlobalPack: true,
      });
      state.client.setQueryData(
        ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-06', legalEntityId: LE_ID }],
        globalWb,
      );
      const globalHtml = renderSsr(
        <HrAttendanceExceptionWorkbenchPanel slug="demo-org" legalEntityId={LE_ID} month="2026-06" />,
        'en',
      );
      expect(globalHtml, `global ${tz} pack attr`).toContain('data-localization-pack="global"');
      expect(globalHtml, `global ${tz} badge`).toContain(tz);
      expect(globalHtml, `global ${tz} no cap badge`).not.toContain('hr-workbench-cap-risk-');
      expect(globalHtml, `global ${tz} no Art 107/127`).not.toMatch(VN_ART_107_127_TERMS);
    }

    // 4. Global org suppresses HrAnnualOvertimeCapPanel completely and hides Art. 127 note on HrAttendancePage.
    expect(
      renderSsr(
        <HrAnnualOvertimeCapPanel legalEntityId={LE_ID} year={2026} isGlobalPack={true} />,
        'en',
      ),
    ).toBe('');

    const currentGlobalMonth = localMonthInTimeZone(new Date(), 'America/New_York');
    state.client.clear();
    state.currentOrg = 'global-org';
    state.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'global-org', role: 'admin' }] });
    state.client.setQueryData(['org', 'get', {}], {
      slug: 'global-org',
      localizationPack: 'global',
      countryCode: 'US',
    });
    state.client.setQueryData(['legalEntities', 'list', {}], [
      { id: LE_ID, name: 'Global Co', isDefault: true },
    ]);
    state.client.setQueryData(
      ['hr', 'attendance', 'list', { month: currentGlobalMonth, anomaliesOnly: false }],
      makeAttendanceList(currentGlobalMonth),
    );
    state.client.setQueryData(['hr', 'payroll', 'employees', 'list', {}], []);
    state.client.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], []);
    const globalPageHtml = renderSsr(<HrAttendancePage />, 'en');
    expect(globalPageHtml).toContain('data-testid="hr-attendance-stat-strip"');
    expect(globalPageHtml).toContain(enMessages.hrAttendance.noLateFineNoteGlobal);
    expect(globalPageHtml).not.toContain('data-testid="hr-attendance-ot-cap-card"');
    expect(globalPageHtml).not.toMatch(VN_ART_107_127_TERMS);

    // 5. HrTimesheetFreezePanel renders non-VN org timezone cleanly.
    state.client.setQueryData(
      ['hr', 'timesheetPeriod', 'get', { legalEntityId: LE_ID, month: '2026-06' }],
      {
        legalEntityId: LE_ID,
        month: '2026-06',
        period: null,
        rows: [],
        counts: { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 },
      },
    );
    const freezeHtml = renderSsr(
      <HrTimesheetFreezePanel
        legalEntityId={LE_ID}
        month="2026-06"
        isAdmin={true}
        orgTimezone="America/New_York"
        onMonthChange={() => undefined}
      />,
      'en',
    );
    expect(freezeHtml).toContain('data-timezone="America/New_York"');
    expect(freezeHtml).not.toContain('+07:00');

    // 6. VN org renders Art. 107 cap badges, HrAnnualOvertimeCapPanel, and Art. 127 note.
    const currentVnMonth = localMonthInTimeZone(new Date(), 'Asia/Ho_Chi_Minh');
    state.client.clear();
    state.currentOrg = 'vn-org';
    const vnWb = makeCanonicalWorkbenchRead({ localizationPack: 'vn', isGlobalPack: false });
    state.client.setQueryData(
      ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-06', legalEntityId: LE_ID }],
      vnWb,
    );
    const vnWbHtml = renderSsr(
      <HrAttendanceExceptionWorkbenchPanel slug="vn-org" legalEntityId={LE_ID} month="2026-06" />,
      'vi',
    );
    expect(vnWbHtml).toContain(`data-testid="hr-workbench-cap-risk-pending_overtime:${OT_CAP_ID}"`);

    state.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'vn-org', role: 'admin' }] });
    state.client.setQueryData(['org', 'get', {}], {
      slug: 'vn-org',
      localizationPack: 'vn',
      countryCode: 'VN',
    });
    state.client.setQueryData(['legalEntities', 'list', {}], [
      { id: LE_ID, name: 'VN Co', isDefault: true },
    ]);
    state.client.setQueryData(
      ['hr', 'attendance', 'list', { month: currentVnMonth, anomaliesOnly: false }],
      makeAttendanceList(currentVnMonth),
    );
    state.client.setQueryData(['hr', 'payroll', 'employees', 'list', {}], []);
    state.client.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], []);
    const vnPageHtml = renderSsr(<HrAttendancePage />, 'vi');
    expect(vnPageHtml).toContain('data-testid="hr-attendance-ot-cap-card"');
    expect(vnPageHtml).toContain('Điều 127');

    // 7. Static source guard: zero hardcoded VN_OFFSET_MS or +07:00 in code lines across Stage 45 Web UI files.
    for (const rel of [
      'apps/app/src/components/hr/hr-attendance-exception-workbench.tsx',
      'apps/app/src/components/hr-timesheet-freeze-panel.tsx',
      'apps/app/src/components/hr-stage11a-holiday-ot-panels.tsx',
      'apps/app/src/routes/hr-attendance.tsx',
    ]) {
      const nonComment = readRepo(rel).replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment, `${rel} no VN_OFFSET_MS`).not.toContain('VN_OFFSET_MS');
      expect(nonComment, `${rel} no +07:00`).not.toContain('+07:00');
    }
  });

  it('surfaces Ly 4 deterministic llmCost: 0 checks with AI off, respects tainted/human-approval cues, and enforces #1210 Vy-only guard', async () => {
    const readPayload = makeCanonicalWorkbenchRead();
    const checksOnlyPayload = makeCanonicalBriefResult({
      aiMode: 'not_requested',
      ai: { ok: false, reason: 'not_requested' },
    });
    const aiOffBriefPayload = makeCanonicalBriefResult({
      aiMode: 'off',
      ai: { ok: false, reason: 'off' },
      llmCost: 0,
      tainted: true,
      humanApprovalRequired: true,
    });

    expect(checksOnlyPayload.checks.map((c) => c.code)).toEqual([
      ...HR_ATTENDANCE_WORKBENCH_CHECK_CODES,
    ]);
    expect(checksOnlyPayload.checks.every((c) => c.llmCost === 0)).toBe(true);
    expect(aiOffBriefPayload.tainted).toBe(true);
    expect(aiOffBriefPayload.humanApprovalRequired).toBe(true);

    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', () =>
      Promise.resolve(readPayload),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', () =>
      Promise.resolve({ aiStopped: true, aiBudgetSpent: false }),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', () =>
      Promise.resolve(checksOnlyPayload),
    );
    state.mutationHandlers.set('hr.attendance.exceptionWorkbench.brief', () =>
      Promise.resolve(aiOffBriefPayload),
    );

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
              <HrAttendanceExceptionWorkbenchPanel
                slug="demo-org"
                legalEntityId={LE_ID}
                month="2026-06"
              />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      await waitUntil(
        () => findByTestId(rootNode, 'hr-workbench-ly-checks') !== null,
        'Ly 4 deterministic checks rendered',
      );

      // AI off notice renders while all 4 deterministic checks render automatically (0 metered brief calls yet).
      expect(findByTestId(rootNode, 'hr-workbench-ai-status-notice')).not.toBeNull();
      for (const code of HR_ATTENDANCE_WORKBENCH_CHECK_CODES) {
        expect(findByTestId(rootNode, `hr-workbench-check-${code}`), code).not.toBeNull();
      }
      const briefQueryCalls = state.calls.filter(
        (c) => c.route === 'hr.attendance.exceptionWorkbench.brief',
      );
      expect(briefQueryCalls).toHaveLength(1);
      expect(briefQueryCalls[0]?.input).toMatchObject({ checksOnly: true });

      // Human approval notice is always rendered and clicking the task-framed button returns AI-off fallback.
      const lySectionText = findByTestId(rootNode, 'hr-workbench-ly-section')?.textContent ?? '';
      expect(lySectionText).toContain('Works fully with AI off');
      expect(lySectionText).toContain('a person always approves');
      expect(lySectionText).not.toMatch(VY_ONLY_FORBIDDEN);

      await act(async () => {
        clickNode(findByTestId(rootNode, 'hr-workbench-ly-brief-btn')!);
      });
      await waitUntil(
        () => findByTestId(rootNode, 'hr-workbench-ly-brief-result') !== null,
        'Ly brief fallback rendered',
      );
      expect(findByTestId(rootNode, 'hr-workbench-ly-fallback')).not.toBeNull();
      expect(findByTestId(rootNode, 'hr-workbench-ly-ai-mode')?.textContent).toContain('AI off');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }

    // Strict accented + unaccented #1210 Vy-only guard across Web sources and Stage 45 i18n bundles.
    for (const banned of [
      'Hỏi Ly',
      'Hoi Ly',
      'Ask Ly',
      'trợ lý',
      'tro ly',
      'assistant',
      'Chatbot',
      'chat drawer',
    ]) {
      expect(banned.normalize('NFC'), banned).toMatch(VY_ONLY_FORBIDDEN);
    }

    for (const relPath of STAGE_45_WEB_FILES) {
      const nonComment = readRepo(relPath).replace(/^\s*(?:\/\/|\*).*$/gm, '');
      expect(nonComment.normalize('NFC'), `#1210 in ${relPath}`).not.toMatch(VY_ONLY_FORBIDDEN);
    }

    for (const messages of [enMessages, viMessages]) {
      const entries = [
        ...leaves(messages.hrAttendance.exceptionWorkbench, 'hrAttendance.exceptionWorkbench'),
        ...leaves(messages.hrAttendance.sections, 'hrAttendance.sections'),
        ['today.items.hr.attendanceExceptionsPending', messages.today.items.hr.attendanceExceptionsPending],
        ['today.items.hr.attendancePrePayrollUnfrozen', messages.today.items.hr.attendancePrePayrollUnfrozen],
      ] as const;
      for (const [path, text] of entries) {
        expect(text.normalize('NFC'), `#1210 in ${path}`).not.toMatch(VY_ONLY_FORBIDDEN);
      }
    }
  });

  it('pins exact Stage 45 Vy watch IDs and rollover &month=YYYY-MM deep-links across today.ts, Web, and Mobile', () => {
    const todaySrc = readRepo('modules/hr/src/today.ts');
    const attendanceRouteSrc = readRepo('apps/app/src/routes/hr-attendance.tsx');
    const mobileOpsModelSrc = readRepo('apps/mobile/src/screens/hr/ops-pulse-model.ts');

    for (const watch of STAGE_45_WATCHES) {
      // 1. Server modules/hr/src/today.ts pins exact IDs, hrTitle keys, base + rollover hrefs, and content-free guard.
      const positions = findAllOccurrences(todaySrc, `id: '${watch.id}'`);
      expect(positions.length, `${watch.id} emissions in today.ts`).toBe(
        watch.expectedEmissionsInTodayTs,
      );
      for (const pos of positions) {
        const blockStart = Math.max(0, pos - 420);
        const blockEnd = todaySrc.indexOf('});', pos);
        const block = todaySrc.slice(blockStart, blockEnd);
        expect(block, watch.id).toContain(`hrTitle('${watch.titleKey}'`);
        expect(block, watch.id).toContain(watch.baseHref);
        expect(block, `${watch.id} rollover month`).toContain('&month=');
        expect(block, `${watch.id} content-free`).not.toMatch(
          /employeeName|fullName|reason|salary|baseWage|bhxh/i,
        );
      }

      // 2. Web vy-hr-watches.ts & vy-today.ts canonical hrefs + rollover month preservation + hostile rejection.
      expect(HR_ATTENDANCE_WORKBENCH_WATCH_HREFS[watch.id]).toBe(watch.baseHref);
      expect(safeHrHref(watch.baseHref)).toBe(watch.baseHref);
      expect(safeHrHref(watch.rolloverHref)).toBe(watch.rolloverHref);
      expect(hrAttendanceWorkbenchWatchHref(watch.id, watch.baseHref)).toBe(watch.baseHref);
      expect(hrAttendanceWorkbenchWatchHref(watch.id, watch.rolloverHref)).toBe(watch.rolloverHref);
      expect(hrTodayWatchHref(watch.id, watch.rolloverHref)).toBe(watch.rolloverHref);
      expect(
        hrAttendanceWorkbenchWatchHref(watch.id, `${watch.baseHref}&month=2026-13`),
        'invalid month stripped',
      ).toBe(watch.baseHref);
      expect(
        hrAttendanceWorkbenchWatchHref(watch.id, 'https://evil.example/hr/attendance?month=2026-05'),
        'external host rejected',
      ).toBe(watch.baseHref);
      expect(
        safeTodayItemPath('demo-org', { app: 'hr', id: watch.id, href: watch.rolloverHref }),
      ).toBe(`/demo-org${watch.rolloverHref}`);

      // 3. Web deep-link parser matches both base and rollover watch hrefs.
      const baseSearch = watch.baseHref.slice(watch.baseHref.indexOf('?'));
      const rolloverSearch = watch.rolloverHref.slice(watch.rolloverHref.indexOf('?'));
      expect(resolveAttendanceWorkbenchDeepLink(baseSearch)).toEqual(watch.deepLinkBase);
      expect(resolveAttendanceWorkbenchDeepLink(rolloverSearch)).toEqual(watch.deepLinkRollover);

      // 4. Mobile ops-pulse-model.ts pins the exact same watch ID and canonical base href.
      expect(mobileOpsModelSrc, `mobile watch ID ${watch.id}`).toContain(`'${watch.id}'`);
      expect(mobileOpsModelSrc, `mobile watch href ${watch.baseHref}`).toContain(`'${watch.baseHref}'`);
    }

    // Invalid month query param never passes deep-link validation; Guided Payroll Step 2 href preserves scope.
    expect(resolveAttendanceWorkbenchDeepLink('?view=exceptions&month=2026-99')).toEqual({
      viewExceptions: true,
      focusFreeze: false,
      month: null,
    });
    expect(
      buildGuidedPayrollStep2Href('demo-org', RUN_ID, { month: '2026-06', legalEntityId: LE_ID }),
    ).toBe(`/demo-org/hr/payroll?mode=guided&step=2&runId=${RUN_ID}&month=2026-06&legalEntityId=${LE_ID}`);

    // hr-attendance.tsx wires resolveAttendanceWorkbenchDeepLink into both admin & member panel mounts.
    expect(attendanceRouteSrc).toContain('resolveAttendanceWorkbenchDeepLink');
    expect(
      findAllOccurrences(attendanceRouteSrc, '<HrAttendanceExceptionWorkbenchPanel').length,
      'admin and member HrAttendanceExceptionWorkbenchPanel mounts',
    ).toBe(2);
  });

  it('locks >= 44px touch targets, semantic tokens, SPDX headers, zero em/en dashes, and vi/en i18n parity', () => {
    // 1. Stage 45 Today watch titles in en/vi
    for (const { titleKey } of STAGE_45_WATCHES) {
      const enVal = enMessages.today.items.hr[titleKey];
      const viVal = viMessages.today.items.hr[titleKey];
      expect(enVal.trim().length, `${titleKey}:en`).toBeGreaterThan(0);
      expect(viVal.trim().length, `${titleKey}:vi`).toBeGreaterThan(0);
      expect(viVal, `${titleKey} translated`).not.toBe(enVal);
      expect(extractPlaceholders(viVal), `${titleKey} placeholders`).toEqual(
        extractPlaceholders(enVal),
      );
      expect(enVal, `${titleKey}:en dash`).not.toMatch(EM_OR_EN_DASH);
      expect(viVal, `${titleKey}:vi dash`).not.toMatch(EM_OR_EN_DASH);
    }

    // 2. Full hrAttendance.exceptionWorkbench & hrAttendance.sections key + placeholder parity
    for (const [sectionName, enTree, viTree] of [
      [
        'hrAttendance.exceptionWorkbench',
        enMessages.hrAttendance.exceptionWorkbench,
        viMessages.hrAttendance.exceptionWorkbench,
      ],
      [
        'hrAttendance.sections',
        enMessages.hrAttendance.sections,
        viMessages.hrAttendance.sections,
      ],
    ] as const) {
      const enLeaves = leaves(enTree);
      const viLeaves = leaves(viTree);
      const enMap = new Map(enLeaves);
      const viMap = new Map(viLeaves);
      expect(enLeaves.length, sectionName).toBeGreaterThan(0);
      expect([...viMap.keys()].sort(), `${sectionName} keys`).toEqual([...enMap.keys()].sort());
      for (const [key, enText] of enLeaves) {
        const viText = viMap.get(key) ?? '';
        expect(enText.trim().length, `${sectionName}.${key}:en`).toBeGreaterThan(0);
        expect(viText.trim().length, `${sectionName}.${key}:vi`).toBeGreaterThan(0);
        expect(extractPlaceholders(viText), `${sectionName}.${key} placeholders`).toEqual(
          extractPlaceholders(enText),
        );
        expect(enText, `${sectionName}.${key}:en dash`).not.toMatch(EM_OR_EN_DASH);
        expect(viText, `${sectionName}.${key}:vi dash`).not.toMatch(EM_OR_EN_DASH);
      }
    }

    // 3. SPDX headers, zero em/en dashes, >= 44px phone touch targets, and semantic design tokens.
    for (const relPath of STAGE_45_WEB_FILES) {
      const src = readRepo(relPath);
      expect(src.split('\n')[0], `SPDX ${relPath}`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `dash ${relPath}`).not.toMatch(EM_OR_EN_DASH);
    }

    const touchTargetSrc = readRepo('apps/app/src/lib/touch-target.ts');
    expect(touchTargetSrc).toContain('max-md:min-h-11');

    const workbenchSrc = readRepo('apps/app/src/components/hr/hr-attendance-exception-workbench.tsx');
    expect(workbenchSrc).toContain('PHONE_TARGET');
    expect(workbenchSrc).toContain('max-md:min-h-11');
    expect(workbenchSrc).toContain('max-md:min-w-11');
    expect(workbenchSrc).toContain('bg-card');
    expect(workbenchSrc).toContain('border-border');
    expect(workbenchSrc).toContain('text-foreground');
    expect(workbenchSrc).toContain('text-muted-foreground');
    // Zero raw hex colors in code lines (excluding comment lines referencing issue numbers like #12891).
    const workbenchNonComment = workbenchSrc.replace(/^\s*(?:\/\/|\*).*$/gm, '');
    expect(workbenchNonComment).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
