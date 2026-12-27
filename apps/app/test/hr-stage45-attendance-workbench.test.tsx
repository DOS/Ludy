// SPDX-License-Identifier: AGPL-3.0-only
// Stage 45 S45-3 (#12891, docs/plan/payroll.md Section 47) unit tests:
// Unified Exception-First Time/OT Workbench, Safe Batch Approve Clean,
// Sticky Pre-Payroll Handoff Strip (Lock Timesheet -> Stage 42 Guided Payroll Step 2),
// Ly 4 deterministic checks + click-only brief, Global (ludy.so) timezone & Art. 107/127 parity,
// cross-org slug guard, org-switch hygiene, Vy watch deep-links, a11y touch targets, and #1210 guard.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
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
  buildFillCheckoutAdjustInput,
  buildGuidedPayrollStep2Href,
  filterWorkbenchItems,
  formatTimeInTimeZone,
  resolveAttendanceWorkbenchDeepLink,
  selectCleanBatchWorkbenchItems,
} = await import('../src/components/hr/hr-attendance-exception-workbench.tsx');
const {
  HrTimesheetFreezePanel,
  hasInvalidPublishDeadline,
  isoToLocalDateTimeInTimeZone,
  localDateTimeInTimeZoneToIso,
  resolvePublishDeadlinePayload,
} = await import('../src/components/hr-timesheet-freeze-panel.tsx');
const { HrAnnualOvertimeCapPanel } = await import(
  '../src/components/hr-stage11a-holiday-ot-panels.tsx'
);
const { resolvePayrollGuidedScopeSearch } = await import(
  '../src/components/hr/HrGuidedPayrollWizard.tsx'
);
const { HrAttendancePage, buildAttendanceAdjustInput, hasInvalidAdjustmentTime } = await import(
  '../src/routes/hr-attendance.tsx'
);
const {
  HR_ATTENDANCE_WORKBENCH_WATCH_HREFS,
  hrAttendanceWorkbenchWatchHref,
  hrTodayWatchHref,
} = await import('../src/lib/vy-hr-watches.ts');
const { safeTodayItemPath } = await import('../src/lib/vy-today.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const LE_ID = '00000000-0000-7000-8000-000000004501';
const EMP_1 = '00000000-0000-7000-8000-000000004511';
const EMP_2 = '00000000-0000-7000-8000-000000004512';
const EMP_3 = '00000000-0000-7000-8000-000000004513';
const EMP_4 = '00000000-0000-7000-8000-000000004514';
const EMP_5 = '00000000-0000-7000-8000-000000004515';
const LOG_MISSING_ID = '00000000-0000-7000-8000-000000004521';
const LOG_GEO_ID = '00000000-0000-7000-8000-000000004522';
const KIOSK_PUNCH_ID = '00000000-0000-7000-8000-000000004523';
const CORR_CLEAN_ID = '00000000-0000-7000-8000-000000004524';
const CORR_PENDING_ID = '00000000-0000-7000-8000-000000004529';
const OT_CLEAN_ID = '00000000-0000-7000-8000-000000004525';
const OT_CAP_ID = '00000000-0000-7000-8000-000000004526';
const OT_SELF_ID = '00000000-0000-7000-8000-000000004527';
const DISPUTE_ROW_ID = '00000000-0000-7000-8000-000000004528';
const PERIOD_ID = '00000000-0000-7000-8000-000000004531';
const RUN_ID = '00000000-0000-7000-8000-000000004541';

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

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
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

function renderSsr(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <I18nProvider>{element}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    out.push(...collectLeafEntries(v, next));
  }
  return out;
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{([a-zA-Z0-9_]+)(?:,|\})/g) ?? [];
  return Array.from(new Set(matches.map((m) => m.slice(1, -1)))).sort();
}

function makeWorkbenchData(
  overrides: Partial<HrAttendanceExceptionWorkbenchReadResult> = {},
): HrAttendanceExceptionWorkbenchReadResult {
  const items: HrAttendanceExceptionWorkbenchItem[] = [
    {
      id: `missing_checkout:${LOG_MISSING_ID}`,
      bucket: 'missing_checkout',
      sourceId: LOG_MISSING_ID,
      employeeId: EMP_1,
      employeeName: 'Nguyễn Văn An',
      departmentId: null,
      departmentName: 'Kỹ thuật',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-15',
      status: 'missing_checkout',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: null,
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: null,
      missingCheckoutCount: 1,
      checkedInAt: '2026-04-15T01:30:00.000Z',
      checkedOutAt: null,
      createdAt: '2026-04-15T01:30:00.000Z',
    },
    {
      id: `geofence_kiosk_anomaly:log:${LOG_GEO_ID}`,
      bucket: 'geofence_kiosk_anomaly',
      sourceId: LOG_GEO_ID,
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      departmentId: null,
      departmentName: 'Vận hành',
      workLocationId: null,
      workLocationName: 'Kho Thủ Đức',
      workDate: '2026-04-16',
      status: 'unverified',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: 'geofence_outside',
      correctionKind: null,
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: null,
      missingCheckoutCount: null,
      checkedInAt: '2026-04-16T01:15:00.000Z',
      checkedOutAt: '2026-04-16T10:15:00.000Z',
      createdAt: '2026-04-16T01:15:00.000Z',
    },
    {
      id: `geofence_kiosk_anomaly:kiosk:${KIOSK_PUNCH_ID}`,
      bucket: 'geofence_kiosk_anomaly',
      sourceId: KIOSK_PUNCH_ID,
      employeeId: EMP_2,
      employeeName: 'Trần Thị Bình',
      departmentId: null,
      departmentName: 'Vận hành',
      workLocationId: null,
      workLocationName: 'Kho Thủ Đức',
      workDate: '2026-04-16',
      status: 'pending',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: 'kiosk_offline_pending',
      correctionKind: null,
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: null,
      missingCheckoutCount: null,
      checkedInAt: '2026-04-16T01:20:00.000Z',
      checkedOutAt: null,
      createdAt: '2026-04-16T01:20:00.000Z',
    },
    {
      id: `attendance_correction:${CORR_CLEAN_ID}`,
      bucket: 'attendance_correction',
      sourceId: CORR_CLEAN_ID,
      employeeId: EMP_3,
      employeeName: 'Lê Hoàng Cường',
      departmentId: null,
      departmentName: 'Kỹ thuật',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-14',
      status: 'pending_final',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: true,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: 'missed_checkout',
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: true,
      missingCheckoutCount: null,
      checkedInAt: '2026-04-14T01:30:00.000Z',
      checkedOutAt: '2026-04-14T10:30:00.000Z',
      createdAt: '2026-04-14T11:00:00.000Z',
    },
    {
      id: `attendance_correction:${CORR_PENDING_ID}`,
      bucket: 'attendance_correction',
      sourceId: CORR_PENDING_ID,
      employeeId: EMP_3,
      employeeName: 'Lê Hoàng Cường',
      departmentId: null,
      departmentName: 'Kỹ thuật',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-13',
      status: 'pending',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: 'time_adjustment',
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: false,
      missingCheckoutCount: null,
      checkedInAt: '2026-04-13T01:30:00.000Z',
      checkedOutAt: '2026-04-13T10:30:00.000Z',
      createdAt: '2026-04-13T11:00:00.000Z',
    },
    {
      id: `pending_overtime:${OT_CLEAN_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CLEAN_ID,
      employeeId: EMP_4,
      employeeName: 'Phạm Minh Dũng',
      departmentId: null,
      departmentName: 'Kinh doanh',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-17',
      status: 'pending_l1',
      hours: '2.5',
      canAct: true,
      isSelf: false,
      batchEligible: true,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: false,
      cleanMatch: true,
      missingCheckoutCount: null,
      checkedInAt: null,
      checkedOutAt: null,
      createdAt: '2026-04-17T09:00:00.000Z',
    },
    {
      id: `pending_overtime:${OT_CAP_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_CAP_ID,
      employeeId: EMP_4,
      employeeName: 'Phạm Minh Dũng',
      departmentId: null,
      departmentName: 'Kinh doanh',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-18',
      status: 'pending_final',
      hours: '4',
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: true,
      capNearRisk: true,
      capRiskDetail: {
        exceedsDailyCombined12h: false,
        exceedsMonthly40h: true,
        nearMonthly40h: true,
        exceedsAnnualCap: true,
        nearAnnualCap: true,
        dailyCombinedHours: '10',
        monthlyOtHours: '42',
        annualOtHours: '205',
        annualCapHours: 200,
        warningCodes: ['annual_cap_exceeded', 'monthly_cap_exceeded'],
      },
      anomalyKind: null,
      correctionKind: null,
      dayType: 'weekend',
      isNight: true,
      creditToCompOff: false,
      cleanMatch: false,
      missingCheckoutCount: null,
      checkedInAt: null,
      checkedOutAt: null,
      createdAt: '2026-04-18T09:00:00.000Z',
    },
    {
      id: `pending_overtime:${OT_SELF_ID}`,
      bucket: 'pending_overtime',
      sourceId: OT_SELF_ID,
      employeeId: EMP_5,
      employeeName: 'Ngô Thu Hà',
      departmentId: null,
      departmentName: 'Nhân sự',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: '2026-04-18',
      status: 'pending_final',
      hours: '1.5',
      canAct: false,
      isSelf: true,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: null,
      dayType: 'weekday',
      isNight: false,
      creditToCompOff: true,
      cleanMatch: true,
      missingCheckoutCount: null,
      checkedInAt: null,
      checkedOutAt: null,
      createdAt: '2026-04-18T10:00:00.000Z',
    },
    {
      id: `timesheet_dispute:${DISPUTE_ROW_ID}`,
      bucket: 'timesheet_dispute',
      sourceId: DISPUTE_ROW_ID,
      employeeId: EMP_5,
      employeeName: 'Ngô Thu Hà',
      departmentId: null,
      departmentName: 'Nhân sự',
      workLocationId: null,
      workLocationName: 'Văn phòng HCM',
      workDate: null,
      status: 'disputed',
      hours: null,
      canAct: true,
      isSelf: false,
      batchEligible: false,
      capRisk: false,
      capNearRisk: false,
      capRiskDetail: null,
      anomalyKind: null,
      correctionKind: null,
      dayType: null,
      isNight: null,
      creditToCompOff: null,
      cleanMatch: null,
      missingCheckoutCount: null,
      checkedInAt: null,
      checkedOutAt: null,
      createdAt: '2026-04-19T02:00:00.000Z',
    },
  ];

  return zHrAttendanceExceptionWorkbenchReadResult.parse({
    legalEntityId: LE_ID,
    month: '2026-04',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    localizationPack: 'vn',
    isGlobalPack: false,
    viewerCapability: 'admin',
    counts: {
      missing_checkout: 1,
      geofence_kiosk_anomaly: 2,
      attendance_correction: 2,
      pending_overtime: 3,
      timesheet_dispute: 1,
      total: 9,
      cleanApprovableCount: 2,
    },
    items,
    prePayrollReadiness: {
      blockerCount: 9,
      missingCheckoutCount: 1,
      geofenceKioskAnomalyCount: 2,
      pendingCorrectionCount: 2,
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

function makeChecksBrief(
  overrides: Partial<HrAttendanceExceptionWorkbenchBriefResult> = {},
): HrAttendanceExceptionWorkbenchBriefResult {
  return zHrAttendanceExceptionWorkbenchBriefResult.parse({
    legalEntityId: LE_ID,
    month: '2026-04',
    orgTimezone: 'Asia/Ho_Chi_Minh',
    viewerCapability: 'admin',
    localizationPack: 'vn',
    isGlobalPack: false,
    aiMode: 'not_requested',
    ai: { ok: false, reason: 'not_requested' },
    llmCost: 0,
    generatedAt: '2026-04-19T03:00:00.000Z',
    tainted: true,
    humanApprovalRequired: true,
    checks: [
      {
        code: 'attendance_missing_checkout_unclosed',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E1'],
        summaryVi: '1 lượt thiếu giờ ra chưa xử lý quá 48 giờ.',
        summaryEn: '1 missing check-out open for more than 48 hours.',
      },
      {
        code: 'attendance_kiosk_geofence_anomaly_pending',
        severity: 'warn',
        count: 2,
        llmCost: 0,
        aliases: ['E2'],
        summaryVi: '2 ngoại lệ vị trí hoặc chấm công ngoại tuyến cần soát.',
        summaryEn: '2 geofence or offline kiosk anomalies need review.',
      },
      {
        code: 'attendance_ot_pending_or_cap_risk',
        severity: 'block',
        count: 3,
        llmCost: 0,
        aliases: ['E4'],
        summaryVi: '1 nhân sự sắp vượt trần tăng ca năm 200 giờ.',
        summaryEn: '1 employee is near or over the 200h annual overtime cap.',
      },
      {
        code: 'attendance_timesheet_dispute_blocking_payroll',
        severity: 'block',
        count: 1,
        llmCost: 0,
        aliases: ['E5'],
        summaryVi: '1 phản hồi bảng công đang chặn khóa công kỳ 2026-04.',
        summaryEn: '1 timesheet dispute is blocking 2026-04 freeze.',
      },
    ],
    summary: '',
    deterministicSummary: 'Còn 9 điểm nghẽn cần xử lý trước khi khóa công kỳ 2026-04.',
    highlights: ['1 nhân sự vượt ngưỡng tăng ca', '1 phản hồi bảng công đang mở'],
    nextActions: ['Duyệt nhanh 2 mục hợp lệ', 'Xử lý phản hồi bảng công và khóa kỳ công'],
    ...overrides,
  });
}

function makeAiStatus(
  overrides: Partial<HrAttendanceExceptionWorkbenchAiStatusResult> = {},
): HrAttendanceExceptionWorkbenchAiStatusResult {
  return zHrAttendanceExceptionWorkbenchAiStatusResult.parse({
    aiStopped: false,
    aiBudgetSpent: false,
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

describe('HR Stage 45 S45-3 Attendance Exception Workbench & Global Parity (#12891)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    setActiveLocale('vi');
    state.currentOrg = 'demo-org';
    state.calls = [];
    state.toasts = [];
    state.queryHandlers.clear();
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.client.clear();
  });

  it('parses workbench deep-links, builds Stage 42 Step 2 hrefs, and resolves Vy watches with rollover month hygiene', () => {
    expect(resolveAttendanceWorkbenchDeepLink('?view=exceptions')).toEqual({
      viewExceptions: true,
      focusFreeze: false,
      month: null,
    });
    expect(resolveAttendanceWorkbenchDeepLink('?view=exceptions&focus=freeze&month=2026-03')).toEqual({
      viewExceptions: true,
      focusFreeze: true,
      month: '2026-03',
    });
    expect(resolveAttendanceWorkbenchDeepLink('?view=exceptions&month=2026-13')).toEqual({
      viewExceptions: true,
      focusFreeze: false,
      month: null,
    });

    expect(buildGuidedPayrollStep2Href('demo-org', RUN_ID)).toBe(
      `/demo-org/hr/payroll?mode=guided&step=2&runId=${encodeURIComponent(RUN_ID)}`,
    );
    expect(
      buildGuidedPayrollStep2Href('demo-org', null, { month: '2026-03', legalEntityId: LE_ID }),
    ).toBe(
      `/demo-org/hr/payroll?mode=guided&step=2&month=2026-03&legalEntityId=${encodeURIComponent(LE_ID)}`,
    );
    expect(
      resolvePayrollGuidedScopeSearch(`?mode=guided&step=2&month=2026-03&legalEntityId=${LE_ID}`),
    ).toEqual({
      month: '2026-03',
      legalEntityId: LE_ID,
    });
    expect(resolvePayrollGuidedScopeSearch('?month=bad&legalEntityId=not-a-uuid')).toEqual({
      month: null,
      legalEntityId: null,
    });
    expect(buildGuidedPayrollStep2Href('demo-org', null)).toBe(
      '/demo-org/hr/payroll?mode=guided&step=2',
    );
    expect(buildGuidedPayrollStep2Href(undefined, null)).toBe('/hr/payroll?mode=guided&step=2');

    expect(HR_ATTENDANCE_WORKBENCH_WATCH_HREFS).toEqual({
      'hr-attendance-exceptions-pending': '/hr/attendance?view=exceptions',
      'hr-attendance-pre-payroll-unfrozen': '/hr/attendance?view=exceptions&focus=freeze',
    });
    expect(
      hrAttendanceWorkbenchWatchHref(
        'hr-attendance-exceptions-pending',
        '/hr/attendance?view=exceptions&month=2026-03',
      ),
    ).toBe('/hr/attendance?view=exceptions&month=2026-03');
    expect(
      hrTodayWatchHref(
        'hr-attendance-pre-payroll-unfrozen',
        '/hr/attendance?view=exceptions&focus=freeze&month=2026-03',
      ),
    ).toBe('/hr/attendance?view=exceptions&focus=freeze&month=2026-03');
    expect(
      hrTodayWatchHref(
        'hr-attendance-pre-payroll-unfrozen',
        '/hr/attendance?view=exceptions&focus=freeze&month=invalid',
      ),
    ).toBe('/hr/attendance?view=exceptions&focus=freeze');

    expect(
      safeTodayItemPath('demo-org', {
        app: 'hr',
        id: 'hr-attendance-exceptions-pending',
        href: '/hr/attendance?view=exceptions&month=2026-03',
      }),
    ).toBe('/demo-org/hr/attendance?view=exceptions&month=2026-03');
    expect(
      safeTodayItemPath('demo-org', {
        app: 'hr',
        id: 'hr-attendance-exceptions-pending',
        href: 'javascript:alert(1)',
      }),
    ).toBeNull();
  });

  it('converts timestamps using org IANA timezone (DST-safe), omits blank notes, and handles sub-minute seconds & overnight checkout', () => {
    expect(formatTimeInTimeZone('2026-04-15T01:30:00.000Z', 'Asia/Ho_Chi_Minh')).toBe('08:30');
    expect(formatTimeInTimeZone('2026-04-15T13:30:00.000Z', 'America/New_York')).toBe('09:30');
    expect(formatTimeInTimeZone('2026-01-15T14:30:00.000Z', 'America/New_York')).toBe('09:30');
    expect(formatTimeInTimeZone(null, 'UTC')).toBe('');

    // EDT (UTC-4 in April) vs EST (UTC-5 in January) + reject non-existent spring-forward DST gap
    expect(localDateTimeInTimeZoneToIso('2026-04-15T09:30', 'America/New_York')).toBe(
      '2026-04-15T13:30:00.000Z',
    );
    expect(localDateTimeInTimeZoneToIso('2026-01-15T09:30', 'America/New_York')).toBe(
      '2026-01-15T14:30:00.000Z',
    );
    expect(localDateTimeInTimeZoneToIso('2026-03-08T02:30', 'America/New_York')).toBeNull();
    expect(isoToLocalDateTimeInTimeZone('2026-04-15T13:30:00.000Z', 'America/New_York')).toBe(
      '2026-04-15T09:30',
    );
    expect(
      resolvePublishDeadlinePayload({
        isExistingPeriod: false,
        deadlineDirty: true,
        deadlineLocal: '2026-04-28T17:00',
        timeZone: 'America/New_York',
      }),
    ).toEqual({
      deadlineAt: '2026-04-28T21:00:00.000Z',
    });

    const gapDeadlinePayload = resolvePublishDeadlinePayload({
      isExistingPeriod: true,
      deadlineDirty: true,
      deadlineLocal: '2026-03-08T02:30',
      timeZone: 'America/New_York',
    });
    expect(gapDeadlinePayload).toEqual({ deadlineAt: null });
    expect(
      hasInvalidPublishDeadline({
        isExistingPeriod: true,
        deadlineDirty: true,
        deadlineLocal: '2026-03-08T02:30',
        deadlinePayload: gapDeadlinePayload,
      }),
    ).toBe(true);
    expect(
      hasInvalidPublishDeadline({
        isExistingPeriod: true,
        deadlineDirty: true,
        deadlineLocal: '',
        deadlinePayload: { deadlineAt: null },
      }),
    ).toBe(false);
    expect(
      hasInvalidPublishDeadline({
        isExistingPeriod: true,
        deadlineDirty: false,
        deadlineLocal: '2026-03-08T02:30',
        deadlinePayload: {},
      }),
    ).toBe(false);

    const missingItem = makeWorkbenchData().items[0]!;
    const filledWithNote = buildFillCheckoutAdjustInput({
      item: missingItem,
      checkoutTime: '17:30',
      note: 'Verified with manager',
      timeZone: 'Asia/Ho_Chi_Minh',
      existingLog: {
        checkedInAt: '2026-04-15T01:30:00.000Z',
        checkInMethod: 'qr',
        updatedAt: '2026-04-15T01:35:00.000Z',
      },
    });
    expect(filledWithNote).toMatchObject({
      employeeId: EMP_1,
      workDate: '2026-04-15',
      checkedInAt: '2026-04-15T01:30:00.000Z',
      checkedOutAt: '2026-04-15T10:30:00.000Z',
      checkInMethod: 'qr',
      expectedUpdatedAt: '2026-04-15T01:35:00.000Z',
      status: 'adjusted',
      note: 'Verified with manager',
    });

    // Blank note must omit `note` rather than sending `note: null` (avoids erasing existing log note)
    const filledBlankNote = buildFillCheckoutAdjustInput({
      item: missingItem,
      checkoutTime: '17:30',
      note: '   ',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(filledBlankNote).not.toBeNull();
    expect('note' in filledBlankNote!).toBe(false);

    // Sub-minute check-in seconds (08:30:45) with check-out entered as 08:30 clamps cleanly >= checkedInAt
    const withSeconds = buildFillCheckoutAdjustInput({
      item: { ...missingItem, checkedInAt: '2026-04-15T01:30:45.000Z' },
      checkoutTime: '08:30',
      note: '',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(withSeconds?.checkedOutAt).toBe('2026-04-15T01:30:45.000Z');

    // Overnight shift check-out wraps to next calendar day in org timezone.
    // Server stores work_date in Vietnam time (+07:00): 2026-04-16T02:00Z = 2026-04-15 22:00 EDT / 2026-04-16 09:00 +07:00.
    const overnightItem: HrAttendanceExceptionWorkbenchItem = {
      ...missingItem,
      workDate: '2026-04-16',
      checkedInAt: '2026-04-16T02:00:00.000Z', // 22:00 EDT on 2026-04-15
    };
    expect(
      buildFillCheckoutAdjustInput({
        item: overnightItem,
        checkoutTime: '06:00',
        note: '',
        timeZone: 'America/New_York',
      })?.checkedOutAt,
    ).toBe('2026-04-16T10:00:00.000Z');

    // DST fall-back repeated hour in America/New_York:
    // 2026-11-01T05:50:00Z = 01:50 EDT -> checkout at 01:10 EST is 20 minutes later (06:10Z), NOT +24h20m on Nov 2!
    const dstFallbackItem: HrAttendanceExceptionWorkbenchItem = {
      ...missingItem,
      workDate: '2026-11-01',
      checkedInAt: '2026-11-01T05:50:00.000Z',
    };
    expect(
      buildFillCheckoutAdjustInput({
        item: dstFallbackItem,
        checkoutTime: '01:10',
        note: '',
        timeZone: 'America/New_York',
      })?.checkedOutAt,
    ).toBe('2026-11-01T06:10:00.000Z');

    // Global org west of Vietnam: 13:00 EDT on Apr 15 = 2026-04-15T17:00Z = 2026-04-16 00:00 +07:00 (workDate='2026-04-16').
    // Filling 17:30 EDT must stay on Apr 15 (4.5h shift), never 24h late on Apr 16!
    const usAfternoonItem: HrAttendanceExceptionWorkbenchItem = {
      ...missingItem,
      workDate: '2026-04-16',
      checkedInAt: '2026-04-15T17:00:00.000Z', // 13:00 EDT on 2026-04-15
    };
    expect(
      buildFillCheckoutAdjustInput({
        item: usAfternoonItem,
        checkoutTime: '17:30',
        note: '',
        timeZone: 'America/New_York',
      })?.checkedOutAt,
    ).toBe('2026-04-15T21:30:00.000Z');

    expect(
      buildAttendanceAdjustInput({
        editingRow: {
          employeeId: EMP_1,
          workDate: '2026-04-16',
          checkedInAt: '2026-04-15T17:00:00.000Z',
          checkedOutAt: null,
          updatedAt: '2026-04-15T17:05:00.000Z',
        },
        employeeId: EMP_1,
        workDate: '2026-04-16',
        checkedInTime: '13:00',
        checkedOutTime: '17:30',
        checkInMethod: 'web',
        status: 'adjusted',
        note: 'US afternoon shift',
        timeZone: 'America/New_York',
      }),
    ).toMatchObject({
      checkedInAt: '2026-04-15T17:00:00.000Z',
      checkedOutAt: '2026-04-15T21:30:00.000Z',
      expectedUpdatedAt: '2026-04-15T17:05:00.000Z',
    });

    // Editing check-in time on that same Global row also stays anchored to Apr 15 EDT (not Apr 16)
    expect(
      buildAttendanceAdjustInput({
        editingRow: {
          employeeId: EMP_1,
          workDate: '2026-04-16',
          checkedInAt: '2026-04-15T17:00:00.000Z',
          checkedOutAt: null,
          updatedAt: '2026-04-15T17:05:00.000Z',
        },
        employeeId: EMP_1,
        workDate: '2026-04-16',
        checkedInTime: '13:15',
        checkedOutTime: '17:30',
        checkInMethod: 'web',
        status: 'adjusted',
        note: 'US shift check-in tweak',
        timeZone: 'America/New_York',
      }),
    ).toMatchObject({
      checkedInAt: '2026-04-15T17:15:00.000Z',
      checkedOutAt: '2026-04-15T21:30:00.000Z',
    });

    // Spring-forward DST gap time must be flagged invalid instead of silently sending checkedOutAt: null
    const gapPayload = buildAttendanceAdjustInput({
      editingRow: {
        employeeId: EMP_1,
        workDate: '2026-03-08',
        checkedInAt: '2026-03-08T06:00:00.000Z',
        checkedOutAt: '2026-03-08T14:00:00.000Z',
        updatedAt: '2026-03-08T14:05:00.000Z',
      },
      employeeId: EMP_1,
      workDate: '2026-03-08',
      checkedInTime: '01:00',
      checkedOutTime: '02:30',
      checkInMethod: 'web',
      status: 'adjusted',
      note: 'DST gap test',
      timeZone: 'America/New_York',
    });
    expect(gapPayload.checkedOutAt).toBeNull();
    expect(
      hasInvalidAdjustmentTime({
        checkedInTime: '01:00',
        checkedOutTime: '02:30',
        checkedInAt: gapPayload.checkedInAt,
        checkedOutAt: gapPayload.checkedOutAt,
      }),
    ).toBe(true);
    expect(
      hasInvalidAdjustmentTime({
        checkedInTime: '01:00',
        checkedOutTime: '',
        checkedInAt: gapPayload.checkedInAt,
        checkedOutAt: null,
      }),
    ).toBe(false);

    expect(
      buildAttendanceAdjustInput({
        editingRow: null,
        employeeId: EMP_1,
        workDate: '2026-04-15',
        checkedInTime: '09:00',
        checkedOutTime: '17:00',
        checkInMethod: 'manual',
        status: 'adjusted',
        note: 'US team shift',
        timeZone: 'America/New_York',
      }),
    ).toMatchObject({
      checkedInAt: '2026-04-15T13:00:00.000Z',
      checkedOutAt: '2026-04-15T21:00:00.000Z',
    });
  });

  it('selects only clean, batchEligible, non-self correction/OT items and filters accurately', () => {
    const wb = makeWorkbenchData();
    const clean = selectCleanBatchWorkbenchItems(wb.items);
    expect(clean).toEqual({
      correctionIds: [CORR_CLEAN_ID],
      overtimeIds: [OT_CLEAN_ID],
      total: 2,
    });

    expect(filterWorkbenchItems(wb.items, 'missing_checkout', '').map((i) => i.sourceId)).toEqual([
      LOG_MISSING_ID,
    ]);
    expect(filterWorkbenchItems(wb.items, 'all', 'Cường').map((i) => i.sourceId)).toEqual([
      CORR_CLEAN_ID,
      CORR_PENDING_ID,
    ]);
    expect(filterWorkbenchItems(wb.items, 'geofence_kiosk_anomaly', 'Thủ Đức')).toHaveLength(2);
  });

  it('suppresses VN Art. 107 / Art. 127 UI on Global orgs, guards stale cross-org cache, and resolves US timezone on ?tab=timesheet', () => {
    // 1. HrAnnualOvertimeCapPanel returns empty when isGlobalPack={true} or org.get is global
    expect(
      renderSsr(
        <HrAnnualOvertimeCapPanel
          legalEntityId={LE_ID}
          year={2026}
          isGlobalPack={true}
          onChanged={() => undefined}
        />,
        'en',
      ),
    ).toBe('');

    state.client.setQueryData(['org', 'get', {}], {
      slug: 'demo-org',
      localizationPack: 'global',
      countryCode: 'US',
    });
    expect(
      renderSsr(
        <HrAnnualOvertimeCapPanel
          legalEntityId={LE_ID}
          year={2026}
          onChanged={() => undefined}
        />,
        'en',
      ),
    ).toBe('');

    // 2. HrTimesheetFreezePanel displays org timezone from prop/org.get
    state.client.setQueryData(
      ['hr', 'timesheetPeriod', 'get', { legalEntityId: LE_ID, month: '2026-04' }],
      {
        legalEntityId: LE_ID,
        month: '2026-04',
        period: null,
        rows: [],
        counts: { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 },
      },
    );
    const freezeGlobalHtml = renderSsr(
      <HrTimesheetFreezePanel
        legalEntityId={LE_ID}
        month="2026-04"
        isAdmin={true}
        orgTimezone="America/New_York"
        onMonthChange={() => undefined}
      />,
      'en',
    );
    expect(freezeGlobalHtml).toContain('data-timezone="America/New_York"');
    expect(freezeGlobalHtml).toContain('data-testid="hr-timesheet-deadline-tz"');
    expect(freezeGlobalHtml).toContain('America/New_York');

    // 3. HrAttendanceExceptionWorkbenchPanel hides VN Art. 107 cap badges on Global orgs
    const globalWb = makeWorkbenchData({
      orgTimezone: 'America/New_York',
      localizationPack: 'global',
      isGlobalPack: true,
    });
    state.client.setQueryData(
      ['hr', 'attendance', 'exceptionWorkbench', 'read', { month: '2026-04', legalEntityId: LE_ID }],
      globalWb,
    );
    const wbGlobalHtml = renderSsr(
      <HrAttendanceExceptionWorkbenchPanel
        slug="demo-org"
        legalEntityId={LE_ID}
        month="2026-04"
      />,
      'en',
    );
    expect(wbGlobalHtml).toContain('data-localization-pack="global"');
    expect(wbGlobalHtml).toContain('America/New_York');
    expect(wbGlobalHtml).not.toContain(`hr-workbench-cap-risk-pending_overtime:${OT_CAP_ID}`);

    // 4. HrAttendancePage prevents VN Art. 107/127 flash before org pack resolves AND with stale cross-org cache
    state.client.clear();
    state.currentOrg = 'global-org';
    state.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'global-org', role: 'admin' }] });
    state.client.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Global Co', isDefault: true }]);
    state.client.setQueryData(
      ['hr', 'attendance', 'list', { month: '2026-04', anomaliesOnly: false }],
      makeAttendanceList('2026-04'),
    );
    state.client.setQueryData(['hr', 'payroll', 'employees', 'list', {}], []);
    state.client.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 60 }], []);

    // Stale VN org.get cached under a different slug must NOT leak VN copy into global-org
    state.client.setQueryData(['org', 'get', {}], {
      slug: 'other-vn-org',
      localizationPack: 'vn',
      countryCode: 'VN',
    });
    const staleCrossOrgHtml = renderSsr(<HrAttendancePage />, 'en');
    expect(staleCrossOrgHtml).not.toContain('data-testid="hr-attendance-ot-cap-card"');
    expect(staleCrossOrgHtml).not.toContain('Art. 127');

    // Global org opening ?tab=timesheet with only org.get loaded resolves America/New_York (never VN +07:00)
    state.client.setQueryData(['org', 'get', {}], {
      slug: 'global-org',
      localizationPack: 'global',
      countryCode: 'US',
    });
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const prevLocation = (globalThis as Record<string, unknown>).location;
    try {
      (globalThis as Record<string, unknown>).window = globalThis;
      (globalThis as Record<string, unknown>).location = {
        search: '?tab=timesheet&month=2026-04',
        hash: '',
        origin: 'https://ludy.test',
      };
      state.client.setQueryData(
        ['hr', 'timesheetPeriod', 'get', { legalEntityId: LE_ID, month: '2026-04' }],
        {
          legalEntityId: LE_ID,
          month: '2026-04',
          period: null,
          rows: [],
          counts: { total: 0, pending: 0, confirmed: 0, disputed: 0, resolved: 0 },
        },
      );
      const timesheetTabHtml = renderSsr(<HrAttendancePage />, 'en');
      expect(timesheetTabHtml).toContain('id="hr-attendance-tabpanel-timesheet"');
      expect(timesheetTabHtml).toContain('data-timezone="America/New_York"');
    } finally {
      if (hadWindow) (globalThis as Record<string, unknown>).window = prevWindow;
      else delete (globalThis as Record<string, unknown>).window;
      if (prevLocation !== undefined) (globalThis as Record<string, unknown>).location = prevLocation;
      else delete (globalThis as Record<string, unknown>).location;
    }

    // VN org renders VN Art. 107 panel and Art. 127 note once resolved
    state.currentOrg = 'vn-org';
    state.client.setQueryData(['me', 'get', {}], { orgs: [{ slug: 'vn-org', role: 'admin' }] });
    state.client.setQueryData(['org', 'get', {}], {
      slug: 'vn-org',
      localizationPack: 'vn',
      countryCode: 'VN',
    });
    const vnPageHtml = renderSsr(<HrAttendancePage />, 'vi');
    expect(vnPageHtml).toContain('data-testid="hr-attendance-ot-cap-card"');
    expect(vnPageHtml).toContain('Điều 127');
  });

  it('supports L1 manager deep-link /hr/attendance?view=exceptions and lets L1 switch to Approvals tab', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const prevLocation = (globalThis as Record<string, unknown>).location;
    (globalThis as Record<string, unknown>).location = {
      pathname: '/demo-org/hr/attendance',
      search: '?view=exceptions&month=2026-04',
      hash: '',
      origin: 'https://ludy.test',
    };

    try {
      const l1Wb = makeWorkbenchData({ viewerCapability: 'l1_manager' });
      state.queryHandlers.set('me.get', async () => ({
        orgs: [{ slug: 'demo-org', role: 'member' }],
      }));
      let resolveMarch!: (value: HrAttendanceExceptionWorkbenchReadResult) => void;
      const marchPending = new Promise<HrAttendanceExceptionWorkbenchReadResult>((resolve) => {
        resolveMarch = resolve;
      });
      state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async (input) => {
        const month = (input as { month?: string }).month;
        if (month === '2026-03') return marchPending;
        return l1Wb;
      });
      state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', async () =>
        makeAiStatus(),
      );
      state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
        makeChecksBrief({ viewerCapability: 'l1_manager' }),
      );
      state.queryHandlers.set('hr.approvals.inbox', async () => ({
        todayVn: '2026-04-19',
        callerRole: 'member',
        items: [],
        counts: { total: 1, batchEligible: 0, needsReview: 1, mfaExcluded: 0, delegated: 0 },
        activeDelegationsAsDelegate: [],
      }));

      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <I18nProvider>
              <HrAttendancePage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[id="hr-attendance-member-tabpanel-exceptions"]') !== null,
        'L1 exceptions tab active',
      );
      expect(container.querySelector('[data-testid="hr-attendance-member-month"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-workbench-publish-timesheet-btn"]')).toBeNull();
      expect(container.querySelector('[data-testid="hr-workbench-open-payroll-btn"]')).toBeNull();

      // Clearing month input must be ignored (never sends empty month string)
      await act(async () => {
        setInputValue(container.querySelector('[data-testid="hr-attendance-member-month"]')!, '');
      });
      expect(
        state.calls.some(
          (c) =>
            c.route === 'hr.attendance.exceptionWorkbench.read' &&
            (c.input as { month?: string }).month === '',
        ),
      ).toBe(false);

      // Switching month to an uncached month while loading must keep Exceptions tab & month picker mounted
      await act(async () => {
        setInputValue(
          container.querySelector('[data-testid="hr-attendance-member-month"]')!,
          '2026-03',
        );
      });
      expect(container.querySelector('[id="hr-attendance-member-tabpanel-exceptions"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="hr-attendance-member-month"]')).not.toBeNull();

      await act(async () => {
        resolveMarch(makeWorkbenchData({ month: '2026-03', viewerCapability: 'l1_manager' }));
      });

      // Switch to Approvals tab: must NOT stay trapped on Exceptions
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-attendance-tab-approvals"]')!);
      });
      await waitUntil(
        () => container.querySelector('[id="hr-attendance-member-tabpanel-approvals"]') !== null,
        'L1 switched to approvals tab cleanly',
      );
    } finally {
      if (prevLocation !== undefined) (globalThis as Record<string, unknown>).location = prevLocation;
      else delete (globalThis as Record<string, unknown>).location;
    }
  });

  it('executes interactive bucket filtering, 1-click triage actions, batch approve clean, Ly brief, force-lock handoff, and org-switch reset', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const wb = makeWorkbenchData();
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async () => wb);
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', async () =>
      makeAiStatus({ aiBudgetSpent: true }),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
      makeChecksBrief(),
    );

    const batchRes: HrAttendanceExceptionWorkbenchBatchApproveCleanResult =
      zHrAttendanceExceptionWorkbenchBatchApproveCleanResult.parse({
        month: '2026-04',
        legalEntityId: LE_ID,
        approvedCorrectionIds: [CORR_CLEAN_ID],
        approvedOvertimeIds: [OT_CLEAN_ID],
        skipped: [{ kind: 'pending_overtime', id: OT_CAP_ID, reason: 'ot_cap_breach' }],
      });
    state.mutationHandlers.set(
      'hr.attendance.exceptionWorkbench.batchApproveClean',
      async () => batchRes,
    );
    state.mutationHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
      makeChecksBrief({
        aiMode: 'over_budget',
        ai: { ok: false, reason: 'budget' },
        llmCost: 0,
        summary: 'Deterministic fallback summary when AI budget is exhausted.',
        deterministicSummary: 'Deterministic fallback summary when AI budget is exhausted.',
      }),
    );

    let lockCalls = 0;
    state.mutationHandlers.set('hr.timesheetPeriod.lock', async (input) => {
      lockCalls += 1;
      if (lockCalls === 1 && !(input as { forceLock?: boolean }).forceLock) {
        const err = new Error('Timesheet has open blockers');
        (err as unknown as { code: string }).code = 'HR_TIMESHEET_LOCK_BLOCKED';
        throw err;
      }
      return { ok: true };
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const existingLogs = [
      {
        id: LOG_MISSING_ID,
        employeeId: EMP_1,
        workDate: '2026-04-15',
        checkedInAt: '2026-04-15T01:30:00.000Z',
        checkInMethod: 'qr' as const,
        updatedAt: '2026-04-15T01:35:00.000Z',
      },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <HrAttendanceExceptionWorkbenchPanel
              slug="demo-org"
              legalEntityId={LE_ID}
              month="2026-04"
              attendanceLogs={existingLogs}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-pills"]') !== null,
      'workbench rendered',
    );

    // 1. All 5 pills + self-blocked badge + cap-risk badge + localized unverified status + Ly 4 deterministic checks + AI status notice + handoff strip
    expect(container.querySelector('[data-testid="hr-workbench-pill-missing_checkout"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-pill-geofence_kiosk_anomaly"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-pill-attendance_correction"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-pill-pending_overtime"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-pill-timesheet_dispute"]')).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-workbench-row-geofence_kiosk_anomaly:log:${LOG_GEO_ID}"]`)
        ?.textContent,
    ).toContain(viMessages.hrAttendance.exceptionWorkbench.item.statuses.unverified);
    expect(
      container.querySelector(`[data-testid="hr-workbench-self-badge-pending_overtime:${OT_SELF_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-workbench-approve-pending_overtime:${OT_SELF_ID}"]`),
    ).toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-workbench-cap-risk-pending_overtime:${OT_CAP_ID}"]`),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-ai-status-notice"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="hr-workbench-check-attendance_ot_pending_or_cap_risk"]'),
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-blocker-count"]')?.textContent).toContain('9');
    expect(
      container.querySelector('[data-testid="hr-workbench-open-payroll-btn"]')?.getAttribute('href'),
    ).toBe(
      `/demo-org/hr/payroll?mode=guided&step=2&month=2026-04&legalEntityId=${encodeURIComponent(LE_ID)}&runId=${encodeURIComponent(RUN_ID)}`,
    );

    // 2. Pill filter + inline dispute resolution (confirmationId + opt-in notifyEmployee default false)
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-pill-timesheet_dispute"]')!);
    });
    expect(
      container.querySelector(`[data-testid="hr-workbench-row-timesheet_dispute:${DISPUTE_ROW_ID}"]`),
    ).not.toBeNull();
    expect(
      container.querySelector(`[data-testid="hr-workbench-row-missing_checkout:${LOG_MISSING_ID}"]`),
    ).toBeNull();

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-resolve-dispute-timesheet_dispute:${DISPUTE_ROW_ID}"]`,
        )!,
      );
    });
    expect(
      container.querySelector(
        `[data-testid="hr-workbench-dispute-notify-timesheet_dispute:${DISPUTE_ROW_ID}"]`,
      ),
    ).not.toBeNull();
    await act(async () => {
      setInputValue(
        container.querySelector(
          `[data-testid="hr-workbench-dispute-note-timesheet_dispute:${DISPUTE_ROW_ID}"]`,
        )!,
        'Đã đối soát lại công ngày 15/04',
      );
    });
    await act(async () => {
      submitForm(
        container.querySelector(
          `[data-testid="hr-workbench-resolve-dispute-form-timesheet_dispute:${DISPUTE_ROW_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.timesheetPeriod.resolveDispute' &&
          (c.input as { confirmationId?: string; notifyEmployee?: boolean }).confirmationId ===
            DISPUTE_ROW_ID &&
          (c.input as { notifyEmployee?: boolean }).notifyEmployee === false,
      ),
    ).toBe(true);

    // Reset filter to all
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-clear-filter"]')!);
    });

    // 3. Inline 1-click approve for correction (pending -> approveL1 with L1 toast, pending_final -> approveFinal), OT (l1), geofence, and kiosk offline
    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-approve-attendance_correction:${CORR_PENDING_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.attendance.corrections.approveL1' &&
          (c.input as { requestId?: string }).requestId === CORR_PENDING_ID,
      ),
    ).toBe(true);
    expect(
      state.toasts.some(
        (toastItem) =>
          toastItem.variant === 'success' &&
          toastItem.message ===
            viMessages.hrAttendance.exceptionWorkbench.toasts.approvedL1.replace(
              '{name}',
              'Lê Hoàng Cường',
            ),
      ),
    ).toBe(true);

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-approve-attendance_correction:${CORR_CLEAN_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.attendance.corrections.approveFinal' &&
          (c.input as { requestId?: string }).requestId === CORR_CLEAN_ID,
      ),
    ).toBe(true);

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-approve-pending_overtime:${OT_CLEAN_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.overtimeRequests.approveL1' &&
          (c.input as { requestId?: string }).requestId === OT_CLEAN_ID,
      ),
    ).toBe(true);

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-approve-geofence_kiosk_anomaly:log:${LOG_GEO_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.attendance.decideException' &&
          (c.input as { logId?: string; decision?: string }).logId === LOG_GEO_ID &&
          (c.input as { decision?: string }).decision === 'approved',
      ),
    ).toBe(true);

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-approve-geofence_kiosk_anomaly:kiosk:${KIOSK_PUNCH_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.kiosk.offlinePunch.decide' &&
          JSON.stringify((c.input as { ids?: string[] }).ids) === JSON.stringify([KIOSK_PUNCH_ID]) &&
          (c.input as { decision?: string }).decision === 'approve',
      ),
    ).toBe(true);

    // 4. Inline Fill Missing Check-out (with blank note -> note omitted)
    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });
    await act(async () => {
      setInputValue(
        container.querySelector(
          `[data-testid="hr-workbench-fill-time-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
        '18:00',
      );
    });
    await act(async () => {
      submitForm(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-form-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.attendance.adjust' &&
          (c.input as { employeeId?: string; checkedOutAt?: string }).employeeId === EMP_1 &&
          (c.input as { checkedOutAt?: string }).checkedOutAt === '2026-04-15T11:00:00.000Z' &&
          (c.input as { checkInMethod?: string }).checkInMethod === 'qr' &&
          (c.input as { expectedUpdatedAt?: string }).expectedUpdatedAt ===
            '2026-04-15T01:35:00.000Z' &&
          !('note' in (c.input as Record<string, unknown>)),
      ),
    ).toBe(true);

    // 5. Safe Batch Approve Clean flow + approved/skipped summary
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-batch-approve-btn"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-batch-confirm-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-batch-result"]') !== null,
      'batch approve result displayed',
    );
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.attendance.exceptionWorkbench.batchApproveClean' &&
          JSON.stringify((c.input as { correctionIds?: string[] }).correctionIds) ===
            JSON.stringify([CORR_CLEAN_ID]) &&
          JSON.stringify((c.input as { overtimeIds?: string[] }).overtimeIds) ===
            JSON.stringify([OT_CLEAN_ID]),
      ),
    ).toBe(true);

    // 6. Click-only Ly metered brief with AI-off deterministic fallback
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-ly-brief-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-ly-fallback"]') !== null,
      'Ly fallback rendered',
    );

    // 7. Sticky Pre-Payroll Handoff Strip: when canLockTimesheet is false (e.g. OT/anomaly blockers remain),
    // clicking Lock MUST open the force-lock note panel WITHOUT calling hr.timesheetPeriod.lock first.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-lock-timesheet-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-force-lock-panel"]') !== null,
      'force-lock prompt shown before RPC when canLockTimesheet is false',
    );
    expect(lockCalls).toBe(0);
    await act(async () => {
      setInputValue(
        container.querySelector('[data-testid="hr-workbench-force-lock-note"]')!,
        'Đã xác nhận chốt công kỳ 2026-04',
      );
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-force-lock-confirm"]')!);
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.timesheetPeriod.lock' &&
          (c.input as { forceLock?: boolean; periodId?: string }).forceLock === true &&
          (c.input as { periodId?: string }).periodId === PERIOD_ID,
      ),
    ).toBe(true);

    // 8. Switching org resets batch result and Ly brief cleanly
    state.currentOrg = 'org-two';
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <HrAttendanceExceptionWorkbenchPanel
              slug="org-two"
              legalEntityId={LE_ID}
              month="2026-04"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="hr-workbench-batch-result"]')).toBeNull();
    expect(container.querySelector('[data-testid="hr-workbench-ly-brief-result"]')).toBeNull();
  });

  it('allows OPC admins to fill their own missing check-out and handles server HR_TIMESHEET_LOCK_BLOCKED when canLockTimesheet is true', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const baseWb = makeWorkbenchData();
    const selfMissingItem: HrAttendanceExceptionWorkbenchItem = {
      ...baseWb.items[0]!,
      isSelf: true,
      canAct: true,
    };
    const opcWb = makeWorkbenchData({
      items: [selfMissingItem],
      counts: {
        missing_checkout: 1,
        geofence_kiosk_anomaly: 0,
        attendance_correction: 0,
        pending_overtime: 0,
        timesheet_dispute: 0,
        total: 1,
        cleanApprovableCount: 0,
      },
      prePayrollReadiness: {
        ...baseWb.prePayrollReadiness,
        blockerCount: 0,
        canLockTimesheet: true,
      },
    });
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async () => opcWb);
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', async () =>
      makeAiStatus(),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
      makeChecksBrief(),
    );
    state.mutationHandlers.set('hr.timesheetPeriod.lock', async (input) => {
      if (!(input as { forceLock?: boolean }).forceLock) {
        const err = new Error('Concurrent blocker appeared');
        (err as unknown as { code: string }).code = 'HR_TIMESHEET_LOCK_BLOCKED';
        throw err;
      }
      return { ok: true };
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const existingLogs = [
      {
        id: LOG_MISSING_ID,
        employeeId: EMP_1,
        workDate: '2026-04-15',
        checkedInAt: '2026-04-15T01:30:00.000Z',
        checkInMethod: 'qr' as const,
        updatedAt: '2026-04-15T01:35:00.000Z',
      },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <HrAttendanceExceptionWorkbenchPanel
              slug="demo-org"
              legalEntityId={LE_ID}
              month="2026-04"
              attendanceLogs={existingLogs}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-missing_checkout:${LOG_MISSING_ID}"]`,
        ) !== null,
      'OPC admin can fill own missing check-out',
    );
    expect(
      container.querySelector(
        `[data-testid="hr-workbench-self-badge-missing_checkout:${LOG_MISSING_ID}"]`,
      ),
    ).toBeNull();

    // When canLockTimesheet is true, Lock invokes forceLock: false and falls back to force-lock panel on server HR_TIMESHEET_LOCK_BLOCKED
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-lock-timesheet-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-force-lock-panel"]') !== null,
      'force-lock fallback opens when server returns HR_TIMESHEET_LOCK_BLOCKED',
    );
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.timesheetPeriod.lock' &&
          (c.input as { forceLock?: boolean }).forceLock === false,
      ),
    ).toBe(true);
  });

  it('handles HR_ATTENDANCE_CONFLICT on Fill Check-out, localizes adjusted status, and offers Republish when 0 rows still have snapshot blockers', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const baseWb = makeWorkbenchData();
    const adjustedMissingItem: HrAttendanceExceptionWorkbenchItem = {
      ...baseWb.items[0]!,
      status: 'adjusted',
    };
    const conflictWb = makeWorkbenchData({
      items: [adjustedMissingItem],
      counts: {
        missing_checkout: 1,
        geofence_kiosk_anomaly: 0,
        attendance_correction: 0,
        pending_overtime: 0,
        timesheet_dispute: 0,
        total: 1,
        cleanApprovableCount: 0,
      },
    });
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async () => conflictWb);
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', async () =>
      makeAiStatus(),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
      makeChecksBrief(),
    );
    state.mutationHandlers.set('hr.attendance.adjust', async () => {
      const err = new Error('Concurrent edit detected');
      (err as unknown as { code: string }).code = 'HR_ATTENDANCE_CONFLICT';
      throw err;
    });

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <HrAttendanceExceptionWorkbenchPanel
              slug="demo-org"
              legalEntityId={LE_ID}
              month="2026-04"
              attendanceLogs={[
                {
                  id: LOG_MISSING_ID,
                  employeeId: EMP_1,
                  workDate: '2026-04-15',
                  checkedInAt: '2026-04-15T01:30:00.000Z',
                  checkInMethod: 'kiosk_pin',
                  updatedAt: '2026-04-15T01:40:00.000Z',
                },
              ]}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector(`[data-testid="hr-workbench-row-missing_checkout:${LOG_MISSING_ID}"]`) !==
        null,
      'adjusted missing_checkout row rendered',
    );
    expect(
      container.querySelector(`[data-testid="hr-workbench-row-missing_checkout:${LOG_MISSING_ID}"]`)
        ?.textContent,
    ).toContain(viMessages.hrAttendance.exceptionWorkbench.item.statuses.adjusted);

    // Open Fill Check-out and trigger HR_ATTENDANCE_CONFLICT -> form closes and conflict toast fires
    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });
    await act(async () => {
      submitForm(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-form-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });
    await waitUntil(
      () =>
        state.toasts.some(
          (t) =>
            t.variant === 'error' &&
            t.message === viMessages.hrAttendance.exceptionWorkbench.toasts.checkoutConflict,
        ),
      'conflict toast displayed on HR_ATTENDANCE_CONFLICT',
    );
    expect(
      container.querySelector(
        `[data-testid="hr-workbench-fill-checkout-form-missing_checkout:${LOG_MISSING_ID}"]`,
      ),
    ).toBeNull();

    // When 0 exception rows remain but blockerCount > 0 on a published period, show blockers empty-state + Republish button
    const noRowsWithBlockersWb = makeWorkbenchData({
      items: [],
      counts: {
        missing_checkout: 0,
        geofence_kiosk_anomaly: 0,
        attendance_correction: 0,
        pending_overtime: 0,
        timesheet_dispute: 0,
        total: 0,
        cleanApprovableCount: 0,
      },
      prePayrollReadiness: {
        ...baseWb.prePayrollReadiness,
        blockerCount: 2,
        unconfirmedTimesheetCount: 2,
        timesheetStatus: 'published',
        canLockTimesheet: false,
      },
    });
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async () => noRowsWithBlockersWb);
    await act(async () => {
      await state.client.invalidateQueries({ queryKey: ['hr', 'attendance'] });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-workbench-empty-blockers"]') !== null,
      'blockers empty state rendered when blockerCount > 0',
    );
    expect(container.querySelector('[data-testid="hr-workbench-empty-clear"]')).toBeNull();
    expect(
      container.querySelector('[data-testid="hr-workbench-republish-timesheet-btn"]'),
    ).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-workbench-republish-timesheet-btn"]')!);
    });
    expect(
      state.calls.some(
        (c) =>
          c.route === 'hr.timesheetPeriod.publish' &&
          (c.input as { month?: string; legalEntityId?: string }).month === '2026-04' &&
          (c.input as { legalEntityId?: string }).legalEntityId === LE_ID,
      ),
    ).toBe(true);
  });

  it('enforces vi/en key & placeholder parity, zero em/en dashes, strict #1210 Vy-only compliance, zero hardcoded VN_OFFSET_MS, SPDX headers, and 44px touch targets', () => {
    // 1. i18n leaf-key and placeholder parity
    expect(collectLeafKeys(viMessages.hrAttendance)).toEqual(
      collectLeafKeys(enMessages.hrAttendance),
    );
    const viEntries = new Map(collectLeafEntries(viMessages.hrAttendance));
    const enEntries = new Map(collectLeafEntries(enMessages.hrAttendance));
    for (const [key, viVal] of viEntries) {
      const enVal = enEntries.get(key) ?? '';
      expect(extractPlaceholders(viVal), `placeholder mismatch on ${key}`).toEqual(
        extractPlaceholders(enVal),
      );
      expect(viVal, `em/en dash in vi.${key}`).not.toMatch(/[\u2013\u2014]/);
      expect(enVal, `em/en dash in en.${key}`).not.toMatch(/[\u2013\u2014]/);
    }

    // 2. Strict #1210 Vy-only guard across new/touched i18n strings (accented + unaccented)
    const vyOnlyForbidden =
      /hỏi\s+ly|hoi\s+ly|ask\s+ly|trợ\s+lý\s+ly|tro\s+ly\s+ly|ly\s+assistant|trợ\s+lý|assistant|chatbot/i;
    const stage45Strings = [
      ...collectLeafEntries(viMessages.hrAttendance.exceptionWorkbench),
      ...collectLeafEntries(enMessages.hrAttendance.exceptionWorkbench),
      ...collectLeafEntries(viMessages.hrAttendance.sections),
      ...collectLeafEntries(enMessages.hrAttendance.sections),
    ];
    for (const [key, value] of stage45Strings) {
      expect(value.normalize('NFC'), `#1210 violation in ${key}`).not.toMatch(vyOnlyForbidden);
    }

    // 3. Source invariants across all S45-3 files
    const testDir = dirname(fileURLToPath(import.meta.url));
    const files = [
      '../src/components/hr/hr-attendance-exception-workbench.tsx',
      '../src/components/hr-timesheet-freeze-panel.tsx',
      '../src/components/hr-stage11a-holiday-ot-panels.tsx',
      '../src/routes/hr-attendance.tsx',
      '../src/lib/vy-hr-watches.ts',
      '../src/lib/vy-today.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(testDir, rel), 'utf8');
      expect(src.split('\n')[0], `missing SPDX header in ${rel}`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      expect(src, `em/en dash in ${rel}`).not.toMatch(/[\u2013\u2014]/);
      expect(src.normalize('NFC'), `#1210 violation in ${rel}`).not.toMatch(vyOnlyForbidden);
    }

    // Hardcoded VN_OFFSET_MS / +07:00 eliminated from freeze panel and attendance route
    const freezeSrc = readFileSync(
      resolve(testDir, '../src/components/hr-timesheet-freeze-panel.tsx'),
      'utf8',
    );
    const attSrc = readFileSync(resolve(testDir, '../src/routes/hr-attendance.tsx'), 'utf8');
    expect(freezeSrc).not.toContain('VN_OFFSET_MS');
    expect(freezeSrc).not.toContain('+07:00');
    expect(attSrc).not.toContain('VN_OFFSET_MS');
    expect(attSrc).not.toContain('+07:00');

    // Touch targets >= 44px height & width on mobile across workbench component
    const wbSrc = readFileSync(
      resolve(testDir, '../src/components/hr/hr-attendance-exception-workbench.tsx'),
      'utf8',
    );
    expect(wbSrc).toContain('PHONE_TARGET');
    expect(wbSrc).toContain('max-md:min-h-11');
    expect(wbSrc).toContain('max-md:min-w-11');
  });

  it('disables Fill Check-out submit and shows missing-row error when fallback hr.attendance.list resolves without finding the target row (#12939)', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);

    const baseWb = makeWorkbenchData();
    const singleMissingWb = makeWorkbenchData({
      items: [baseWb.items[0]!],
      counts: {
        missing_checkout: 1,
        geofence_kiosk_anomaly: 0,
        attendance_correction: 0,
        pending_overtime: 0,
        timesheet_dispute: 0,
        total: 1,
        cleanApprovableCount: 0,
      },
    });
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.read', async () => singleMissingWb);
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.aiStatus', async () =>
      makeAiStatus(),
    );
    state.queryHandlers.set('hr.attendance.exceptionWorkbench.brief', async () =>
      makeChecksBrief(),
    );
    state.queryHandlers.set('hr.attendance.list', async (): Promise<HrAttendanceListResult> => ({
      month: '2026-04',
      today: '2026-04-20',
      legalEntityId: LE_ID,
      logs: [],
      anomalies: [],
      qrConfig: {
        configured: false,
        activeConfigId: null,
        legalEntityId: LE_ID,
        rotatedAt: null,
      },
    }));

    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <HrAttendanceExceptionWorkbenchPanel
              slug="demo-org"
              legalEntityId={LE_ID}
              month="2026-04"
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(
      () =>
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-missing_checkout:${LOG_MISSING_ID}"]`,
        ) !== null,
      'missing_checkout fill button rendered',
    );

    await act(async () => {
      clickNode(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });

    await waitUntil(
      () =>
        container.querySelector(
          `[data-testid="hr-workbench-fill-meta-error-missing_checkout:${LOG_MISSING_ID}"]`,
        ) !== null,
      'missing-row metadata error banner displayed after empty hr.attendance.list response',
    );

    const saveBtn = container.querySelector(
      `[data-testid="hr-workbench-fill-checkout-save-missing_checkout:${LOG_MISSING_ID}"]`,
    )!;
    expect(saveBtn.getAttribute('disabled')).not.toBeNull();

    await act(async () => {
      submitForm(
        container.querySelector(
          `[data-testid="hr-workbench-fill-checkout-form-missing_checkout:${LOG_MISSING_ID}"]`,
        )!,
      );
    });
    expect(state.calls.some((c) => c.route === 'hr.attendance.adjust')).toBe(false);
  });
});
