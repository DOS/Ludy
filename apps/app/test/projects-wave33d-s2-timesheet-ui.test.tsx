// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 2 (#10463): Unit & SSR UI tests for:
//   - VN calendar Mon-Sun week math, duration parsing (1.5 / 1:30 / 90m), keyboard cell nav
//   - Exact decimal.js (ROUND_HALF_UP) Finance invoice draft (VND + FX) & HR CTV payout previews
//   - ProjectWeeklyTimesheetCard keyboard-first Mon-Sun matrix, approval actions, deleted draft recovery
//   - Lazy-mounted ProjectTimeFinanceInvoiceDialog (Finance-ON & Finance-OFF zero-query fallback)
//   - Lazy-mounted ProjectTimeHrPayoutDialog (manager-only, HR-OFF zero-query guard, TT111/2013)
//   - Upgraded ProjectTimeTab / TimeEntryRow approval badges, rejection note, edit/delete locks
//   - VI/EN i18n key parity, zero em/en dashes, zero literal coworker names.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  HrContractorSummary,
  LegalEntity,
  ProjectTimeEntry,
  ProjectTimeSummaryResult,
  ProjectTimeWeeklyGridEntry,
  ProjectTimeWeeklyGridResult,
} from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildEntryStartedAtIso,
  buildWeekDates,
  checkHrPayoutSingleUserBatch,
  formatCellMinutes,
  formatShortDayMonth,
  isFinanceDraftMissingOrDeleted,
  isTimeEntryEligibleForFinanceDraft,
  isTimeEntryEligibleForHrPayout,
  isTimeEntryLockedForEdit,
  mondayOfWeek,
  moveTimesheetCell,
  parseTimesheetDurationToMinutes,
  previewFinanceInvoiceDraft,
  previewHrContractorPayout,
  shiftWeekStart,
  todayInTimeZone,
} from '../src/lib/projects-timesheet.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  enabledModules: new Set<string>(['projects', 'finance', 'hr']),
  queryOptionsPaths: [] as string[],
  timeSummary: null as ProjectTimeSummaryResult | null,
  weeklyGrid: null as ProjectTimeWeeklyGridResult | null,
}));

vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useCrossAppModuleEnabled: (app: string, active = true) =>
    active && testState.enabledModules.has(app),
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
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTrigger: ({ children }: { children?: ReactNode; render?: ReactNode; disabled?: boolean }) => (
    <span>{children}</span>
  ),
  DialogClose: ({ children }: { children?: ReactNode; render?: ReactNode; onClick?: () => void }) => (
    <span>{children}</span>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const joined = path.join('.');
            testState.queryOptionsPaths.push(joined);
            return {
              queryKey: [...path, args?.input ?? {}],
              queryFn: () => {
                if (joined === 'projects.timeSummary') return Promise.resolve(testState.timeSummary);
                if (joined === 'projects.timesheet.weeklyGrid') return Promise.resolve(testState.weeklyGrid);
                return Promise.resolve({});
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: testState.queryClient,
    errorMessage: String,
    getCurrentOrg: () => 'demo-org',
  };
});

const { orpc } = await import('../src/lib/api.ts');
const { browserTimeZone } = await import('../src/lib/my-work.ts');
const { ProjectTimeTab } = await import('../src/components/project-time-panel.tsx');
const { ProjectWeeklyTimesheetCard } = await import(
  '../src/components/projects/project-weekly-timesheet-card.tsx'
);
const { ProjectTimeFinanceInvoiceDialog } = await import(
  '../src/components/projects/project-time-finance-invoice-dialog.tsx'
);
const { ProjectTimeHrPayoutDialog } = await import(
  '../src/components/projects/project-time-hr-payout-dialog.tsx'
);

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={testState.queryClient}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '01900000-0000-7000-8000-000000003301';
const TASK_A_ID = '01900000-0000-7000-8000-000000003311';
const TASK_B_ID = '01900000-0000-7000-8000-000000003312';
const USER_A_ID = '01900000-0000-7000-8000-000000003321';
const USER_B_ID = '01900000-0000-7000-8000-000000003322';
const PARTY_ID = '01900000-0000-7000-8000-000000003331';
const DRAFT_ID = '01900000-0000-7000-8000-000000003341';
const PAYOUT_ID = '01900000-0000-7000-8000-000000003351';
const CONTRACTOR_ID = '01900000-0000-7000-8000-000000003361';
const ENTITY_A_ID = '01900000-0000-7000-8000-000000003371';
const ENTITY_B_ID = '01900000-0000-7000-8000-000000003372';

function makeEntry(overrides: Partial<ProjectTimeEntry> = {}): ProjectTimeEntry {
  return {
    id: '01900000-0000-7000-8000-000000003901',
    projectId: PROJECT_ID,
    taskId: TASK_A_ID,
    taskTitle: 'Thiết kế giao diện trang chủ',
    userId: USER_A_ID,
    userDisplayName: 'Minh Anh',
    startedAt: '2026-12-14T02:00:00.000Z',
    endedAt: '2026-12-14T04:00:00.000Z',
    durationMinutes: 120,
    billable: true,
    hourlyRate: '500000.00',
    billableAmount: '1000000.00',
    costRate: '300000.0000',
    laborCostAmount: '600000.00',
    note: 'Hoàn thiện wireframe',
    billedAt: null,
    invoiceRef: null,
    running: false,
    canManage: true,
    approvalStatus: 'approved',
    submittedAt: '2026-12-14T09:00:00.000Z',
    submittedBy: USER_A_ID,
    approvedAt: '2026-12-14T10:00:00.000Z',
    approvedBy: USER_B_ID,
    rejectionNote: null,
    financeDraftId: null,
    financeHandoffAt: null,
    hrContractorPayoutId: null,
    hrPayoutHandoffAt: null,
    createdAt: '2026-12-14T02:00:00.000Z',
    updatedAt: '2026-12-14T10:00:00.000Z',
    ...overrides,
  };
}

function makeGridEntry(overrides: Partial<ProjectTimeWeeklyGridEntry> = {}): ProjectTimeWeeklyGridEntry {
  const base = makeEntry(overrides);
  return {
    ...base,
    approvalStatus: overrides.approvalStatus ?? 'draft',
    submittedAt: overrides.submittedAt ?? null,
    submittedBy: overrides.submittedBy ?? null,
    approvedAt: overrides.approvedAt ?? null,
    approvedBy: overrides.approvedBy ?? null,
    rejectionNote: overrides.rejectionNote ?? null,
    financeDraftId: overrides.financeDraftId ?? null,
    financeHandoffAt: overrides.financeHandoffAt ?? null,
    hrContractorPayoutId: overrides.hrContractorPayoutId ?? null,
    hrPayoutHandoffAt: overrides.hrPayoutHandoffAt ?? null,
    financeLiveStatus: overrides.financeLiveStatus ?? null,
    hrLiveStatus: overrides.hrLiveStatus ?? null,
  };
}

beforeEach(() => {
  testState.queryClient.clear();
  testState.enabledModules = new Set(['projects', 'finance', 'hr']);
  testState.queryOptionsPaths = [];
  testState.timeSummary = null;
  testState.weeklyGrid = null;
});

describe('Wave 33D S2 pure helpers: calendar math, duration parser, keyboard nav (#10463)', () => {
  it('computes Mon-Sun week dates cleanly across month, year, and leap-year boundaries', () => {
    // 2026-12-16 is Wednesday -> Monday is 2026-12-14
    expect(mondayOfWeek('2026-12-16')).toBe('2026-12-14');
    // 2026-12-20 is Sunday -> Monday is still 2026-12-14
    expect(mondayOfWeek('2026-12-20')).toBe('2026-12-14');
    // 2026-12-14 is Monday -> stays 2026-12-14
    expect(mondayOfWeek('2026-12-14')).toBe('2026-12-14');
    // Leap year 2028-03-01 (Wednesday) -> Monday 2028-02-28, includes 2028-02-29
    expect(mondayOfWeek('2028-03-01')).toBe('2028-02-28');
    expect(buildWeekDates('2028-02-28')).toEqual([
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
      '2028-03-02',
      '2028-03-03',
      '2028-03-04',
      '2028-03-05',
    ]);
    expect(shiftWeekStart('2026-12-28', 1)).toBe('2027-01-04');
    expect(shiftWeekStart('2027-01-04', -1)).toBe('2026-12-28');
    expect(formatShortDayMonth('2026-12-14')).toBe('14/12');
    // 09:00 Asia/Ho_Chi_Minh = 02:00 UTC
    expect(buildEntryStartedAtIso('2026-12-14', 'Asia/Ho_Chi_Minh')).toBe('2026-12-14T02:00:00.000Z');
  });

  it('parses decimal hours, HH:MM, minutes, and composite durations via decimal.js without float drift', () => {
    expect(parseTimesheetDurationToMinutes('1.5')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('1,5')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('1.5h')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('1:30')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('0:45')).toEqual({ ok: true, minutes: 45 });
    expect(parseTimesheetDurationToMinutes('90m')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('1h30m')).toEqual({ ok: true, minutes: 90 });
    expect(parseTimesheetDurationToMinutes('2h 15m')).toEqual({ ok: true, minutes: 135 });
    expect(parseTimesheetDurationToMinutes('240')).toEqual({ ok: true, minutes: 14400 });
    expect(parseTimesheetDurationToMinutes('241')).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parseTimesheetDurationToMinutes('0')).toEqual({ ok: false, reason: 'out_of_range' });
    expect(parseTimesheetDurationToMinutes('1:60')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseTimesheetDurationToMinutes('-1.5')).toEqual({ ok: false, reason: 'invalid' });
    expect(parseTimesheetDurationToMinutes('abc')).toEqual({ ok: false, reason: 'invalid' });

    expect(formatCellMinutes(0, 'vi')).toBe('0');
    expect(formatCellMinutes(90, 'vi')).toBe('1,5');
    expect(formatCellMinutes(90, 'en')).toBe('1.5');
    expect(formatCellMinutes(120, 'vi')).toBe('2');
  });

  it('moves keyboard focus accurately across (rowIndex, dayIndex) for Arrows, Home, End, and Tab', () => {
    expect(moveTimesheetCell({ rowIndex: 0, dayIndex: 0 }, 'ArrowRight', { rowCount: 3 })).toEqual({
      rowIndex: 0,
      dayIndex: 1,
    });
    expect(moveTimesheetCell({ rowIndex: 0, dayIndex: 6 }, 'ArrowRight', { rowCount: 3 })).toEqual({
      rowIndex: 0,
      dayIndex: 6,
    });
    expect(moveTimesheetCell({ rowIndex: 1, dayIndex: 3 }, 'ArrowUp', { rowCount: 3 })).toEqual({
      rowIndex: 0,
      dayIndex: 3,
    });
    expect(moveTimesheetCell({ rowIndex: 1, dayIndex: 3 }, 'ArrowDown', { rowCount: 3 })).toEqual({
      rowIndex: 2,
      dayIndex: 3,
    });
    expect(moveTimesheetCell({ rowIndex: 1, dayIndex: 4 }, 'Home', { rowCount: 3 })).toEqual({
      rowIndex: 1,
      dayIndex: 0,
    });
    expect(moveTimesheetCell({ rowIndex: 1, dayIndex: 1 }, 'End', { rowCount: 3 })).toEqual({
      rowIndex: 1,
      dayIndex: 6,
    });
    // Tab wraps from Sunday row 0 to Monday row 1
    expect(moveTimesheetCell({ rowIndex: 0, dayIndex: 6 }, 'Tab', { rowCount: 3, shiftKey: false })).toEqual({
      rowIndex: 1,
      dayIndex: 0,
    });
    // Shift+Tab wraps from Monday row 1 to Sunday row 0
    expect(moveTimesheetCell({ rowIndex: 1, dayIndex: 0 }, 'Tab', { rowCount: 3, shiftKey: true })).toEqual({
      rowIndex: 0,
      dayIndex: 6,
    });
    // At matrix edges Tab returns null to release focus naturally
    expect(moveTimesheetCell({ rowIndex: 2, dayIndex: 6 }, 'Tab', { rowCount: 3, shiftKey: false })).toBeNull();
    expect(moveTimesheetCell({ rowIndex: 0, dayIndex: 0 }, 'Tab', { rowCount: 3, shiftKey: true })).toBeNull();
  });

  it('enforces edit/delete locks, eligibility guards, deleted Finance draft detection, and single-user HR batching', () => {
    const draft = makeEntry({ approvalStatus: 'draft', billedAt: null, financeDraftId: null, hrContractorPayoutId: null });
    const submitted = makeEntry({ approvalStatus: 'submitted' });
    const approved = makeEntry({ approvalStatus: 'approved' });
    const hrPaid = makeEntry({ approvalStatus: 'draft', hrContractorPayoutId: PAYOUT_ID });

    expect(isTimeEntryLockedForEdit(draft)).toBe(false);
    expect(isTimeEntryLockedForEdit(submitted)).toBe(true);
    expect(isTimeEntryLockedForEdit(approved)).toBe(true);
    expect(isTimeEntryLockedForEdit(hrPaid)).toBe(true);

    expect(isTimeEntryEligibleForFinanceDraft(draft)).toBe(false);
    expect(isTimeEntryEligibleForFinanceDraft(approved)).toBe(true);
    expect(isTimeEntryEligibleForFinanceDraft(makeEntry({ approvalStatus: 'approved', financeDraftId: DRAFT_ID }))).toBe(false);

    expect(isTimeEntryEligibleForHrPayout(draft)).toBe(false);
    expect(isTimeEntryEligibleForHrPayout(approved)).toBe(true);
    expect(isTimeEntryEligibleForHrPayout(makeEntry({ approvalStatus: 'approved', hrContractorPayoutId: PAYOUT_ID }))).toBe(false);

    expect(
      isFinanceDraftMissingOrDeleted(
        {
          financeDraftId: DRAFT_ID,
          financeLiveStatus: { draftId: DRAFT_ID, state: 'deleted', invoiceNumber: null, total: null },
        },
        true,
      ),
    ).toBe(true);
    expect(
      isFinanceDraftMissingOrDeleted(
        {
          financeDraftId: DRAFT_ID,
          financeLiveStatus: { draftId: DRAFT_ID, state: 'deleted', invoiceNumber: null, total: null },
        },
        false,
      ),
    ).toBe(false);
    expect(
      isFinanceDraftMissingOrDeleted(
        {
          financeDraftId: DRAFT_ID,
          financeLiveStatus: { draftId: DRAFT_ID, state: 'unknown', invoiceNumber: null, total: null },
        },
        true,
      ),
    ).toBe(false);
    expect(
      isFinanceDraftMissingOrDeleted(
        {
          financeDraftId: DRAFT_ID,
          financeLiveStatus: { draftId: DRAFT_ID, state: 'draft', invoiceNumber: null, total: '1080000' },
        },
        true,
      ),
    ).toBe(false);

    expect(checkHrPayoutSingleUserBatch([makeEntry({ userId: USER_A_ID })])).toEqual({
      ok: true,
      userId: USER_A_ID,
    });
    expect(
      checkHrPayoutSingleUserBatch([makeEntry({ userId: USER_A_ID }), makeEntry({ userId: USER_B_ID })]),
    ).toMatchObject({ ok: false, reason: 'mixed_users' });
  });
});

describe('Wave 33D S2 exact decimal.js money previews (#10463)', () => {
  it('computes Finance invoice draft VND subtotal, VAT (8%/10%/0%/KCT), total, grouping, and FX conversion', () => {
    const entries = [
      { id: '1', taskId: TASK_A_ID, durationMinutes: 90, hourlyRate: '500000.00' }, // 750,000
      { id: '2', taskId: TASK_A_ID, durationMinutes: 30, hourlyRate: '500000.00' }, // 250,000
      { id: '3', taskId: TASK_B_ID, durationMinutes: 60, hourlyRate: '400000.00' }, // 400,000
    ];

    const groupedByTask = previewFinanceInvoiceDraft({
      entries,
      currency: 'VND',
      vatRate: '8%',
      groupBy: 'task',
    });
    expect(groupedByTask).toEqual({
      ok: true,
      entryCount: 3,
      lineCount: 2,
      totalMinutes: 180,
      totalHours: '3.00',
      currency: 'VND',
      totalNativeAmount: '1400000.00',
      subtotalVnd: '1400000',
      vatVnd: '112000',
      totalVnd: '1512000',
      appliedExchangeRate: null,
    });

    const perEntry10 = previewFinanceInvoiceDraft({
      entries,
      currency: 'VND',
      vatRate: '10%',
      groupBy: 'entry',
    });
    expect(perEntry10.ok).toBe(true);
    if (perEntry10.ok) {
      expect(perEntry10.lineCount).toBe(3);
      expect(perEntry10.vatVnd).toBe('140000');
      expect(perEntry10.totalVnd).toBe('1540000');
    }

    const kct = previewFinanceInvoiceDraft({
      entries,
      currency: 'VND',
      vatRate: 'KCT',
      groupBy: 'task',
    });
    expect(kct.ok).toBe(true);
    if (kct.ok) {
      expect(kct.vatVnd).toBe('0');
      expect(kct.totalVnd).toBe('1400000');
    }

    // Foreign currency requires exchangeRate
    expect(
      previewFinanceInvoiceDraft({
        entries: [{ id: '1', taskId: TASK_A_ID, durationMinutes: 90, hourlyRate: '100.00' }],
        currency: 'USD',
        vatRate: '0%',
        groupBy: 'task',
        exchangeRate: '',
      }),
    ).toEqual({ ok: false, errorCode: 'exchange_rate_required' });

    const usdConverted = previewFinanceInvoiceDraft({
      entries: [{ id: '1', taskId: TASK_A_ID, durationMinutes: 90, hourlyRate: '100.00' }], // 150.00 USD
      currency: 'USD',
      vatRate: '0%',
      groupBy: 'task',
      exchangeRate: '25450',
    });
    expect(usdConverted).toEqual({
      ok: true,
      entryCount: 1,
      lineCount: 1,
      totalMinutes: 90,
      totalHours: '1.50',
      currency: 'USD',
      totalNativeAmount: '150.00',
      subtotalVnd: '3817500',
      vatVnd: '0',
      totalVnd: '3817500',
      appliedExchangeRate: '25450',
    });
  });

  it('computes HR CTV payout gross VND preview across rate sources, FX, and TT111 2,000,000 threshold', () => {
    const costPreview = previewHrContractorPayout({
      entries: [
        { durationMinutes: 240, hourlyRate: '500000.00', costRate: '300000.0000' }, // 1,200,000
        { durationMinutes: 180, hourlyRate: '500000.00', costRate: null }, // falls back to project default 350,000 -> 1,050,000
      ],
      currency: 'VND',
      rateSource: 'cost_rate',
      defaultProjectCostRate: '350000.0000',
    });
    expect(costPreview).toEqual({
      ok: true,
      entryCount: 2,
      totalMinutes: 420,
      totalHours: '7.00',
      currency: 'VND',
      totalNativeAmount: '2250000.00',
      grossVnd: '2250000',
      appliedExchangeRate: null,
      reachesPitThreshold: true,
    });

    const overrideUnderThreshold = previewHrContractorPayout({
      entries: [{ durationMinutes: 120, hourlyRate: null, costRate: null }],
      currency: 'VND',
      rateSource: 'override',
      overrideHourlyRate: '500000',
    });
    expect(overrideUnderThreshold).toEqual({
      ok: true,
      entryCount: 1,
      totalMinutes: 120,
      totalHours: '2.00',
      currency: 'VND',
      totalNativeAmount: '1000000.00',
      grossVnd: '1000000',
      appliedExchangeRate: null,
      reachesPitThreshold: false,
    });

    expect(
      previewHrContractorPayout({
        entries: [{ durationMinutes: 60, hourlyRate: '100.00', costRate: '50.0000' }],
        currency: 'USD',
        rateSource: 'cost_rate',
        exchangeRate: '',
      }),
    ).toEqual({ ok: false, errorCode: 'exchange_rate_required' });
  });
});

describe('Wave 33D S2 SSR UI rendering: Weekly Matrix, Finance & HR dialogs, TimeEntryRow (#10463)', () => {
  it('renders ProjectWeeklyTimesheetCard Mon-Sun grid, focusable scroll region, approval buttons, and deleted draft recovery', () => {
    const tz = browserTimeZone();
    const weekStartOn = mondayOfWeek(todayInTimeZone(tz));
    const days = buildWeekDates(weekStartOn);

    const draftEntry = makeGridEntry({
      id: '01900000-0000-7000-8000-000000004001',
      approvalStatus: 'draft',
      durationMinutes: 90,
      userId: USER_A_ID,
    });
    const submittedEntry = makeGridEntry({
      id: '01900000-0000-7000-8000-000000004002',
      approvalStatus: 'submitted',
      durationMinutes: 120,
      userId: USER_A_ID,
    });
    const deletedDraftEntry = makeGridEntry({
      id: '01900000-0000-7000-8000-000000004003',
      approvalStatus: 'approved',
      durationMinutes: 60,
      userId: USER_A_ID,
      billedAt: '2026-12-14T11:00:00.000Z',
      financeDraftId: DRAFT_ID,
      financeLiveStatus: { draftId: DRAFT_ID, state: 'deleted', invoiceNumber: null, total: null },
    });

    const gridData: ProjectTimeWeeklyGridResult = {
      weekStartOn,
      weekEndOn: days[6]!,
      days: [...days],
      timeZone: tz,
      userId: USER_A_ID,
      userDisplayName: 'Minh Anh',
      projectId: PROJECT_ID,
      financeEnabled: true,
      hrEnabled: true,
      truncated: false,
      rows: [
        {
          projectId: PROJECT_ID,
          projectName: 'Dự án Portal 2026',
          projectCurrency: 'VND',
          taskId: TASK_A_ID,
          taskTitle: 'Thiết kế giao diện trang chủ',
          canManageProject: true,
          days: days.map((date, idx) => ({
            date,
            totalMinutes: idx === 0 ? 90 : idx === 1 ? 120 : idx === 2 ? 60 : 0,
            billableMinutes: idx === 0 ? 90 : idx === 1 ? 120 : idx === 2 ? 60 : 0,
            entryCount: idx <= 2 ? 1 : 0,
            entries:
              idx === 0
                ? [draftEntry]
                : idx === 1
                  ? [submittedEntry]
                  : idx === 2
                    ? [deletedDraftEntry]
                    : [],
          })),
          totalMinutes: 270,
          billableMinutes: 270,
          totalHours: '4.50',
          billableHours: '4.50',
          billableAmount: '2250000.00',
          laborCostAmount: '1350000.00',
        },
      ],
      dayTotals: days.map((date, idx) => ({
        date,
        totalMinutes: idx === 0 ? 90 : idx === 1 ? 120 : idx === 2 ? 60 : 0,
        billableMinutes: idx === 0 ? 90 : idx === 1 ? 120 : idx === 2 ? 60 : 0,
        totalHours: idx === 0 ? '1.50' : idx === 1 ? '2.00' : idx === 2 ? '1.00' : '0.00',
        billableHours: idx === 0 ? '1.50' : idx === 1 ? '2.00' : idx === 2 ? '1.00' : '0.00',
        entryCount: idx <= 2 ? 1 : 0,
      })),
      totals: {
        entryCount: 3,
        draftCount: 1,
        submittedCount: 1,
        approvedCount: 1,
        runningCount: 0,
        billedCount: 1,
        hrHandedOffCount: 0,
        totalMinutes: 270,
        billableMinutes: 270,
        nonBillableMinutes: 0,
        totalHours: '4.50',
        billableHours: '4.50',
        nonBillableHours: '0.00',
        currency: 'VND',
        mixedCurrency: false,
        billableAmount: '2250000.00',
        laborCostAmount: '1350000.00',
      },
    };

    const gridKey = orpc.projects.timesheet.weeklyGrid.queryOptions({
      input: {
        weekStartOn,
        projectId: PROJECT_ID,
        timeZone: tz,
      },
    }).queryKey;
    testState.queryClient.setQueryData(gridKey, gridData);

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectWeeklyTimesheetCard
          slug="demo-org"
          projectId={PROJECT_ID}
          projectCurrency="VND"
          canWrite
          canManageProject
          currentUserId={USER_A_ID}
          tasks={[]}
          members={[
            {
              userId: USER_A_ID,
              displayName: 'Minh Anh',
              email: 'minh.anh@example.com',
              role: 'member',
              onProject: true,
            },
          ]}
          onOpenFinanceDraft={() => undefined}
          onOpenHrPayout={() => undefined}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-weekly-timesheet-card"');
    expect(html).toContain('data-testid="timesheet-matrix-table"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="region"');
    expect(html).toContain('Thiết kế giao diện trang chủ');
    expect(html).toContain('data-testid="timesheet-batch-submit-btn"');
    expect(html).toContain('Gửi duyệt tuần (1)');
    expect(html).toContain('data-testid="timesheet-batch-approve-btn"');
    expect(html).toContain('Duyệt hàng loạt (1)');
    expect(html).toContain('data-testid="timesheet-batch-reject-toggle-btn"');
    expect(html).toContain('data-testid="timesheet-deleted-draft-banner"');
    expect(html).toContain('Gỡ liên kết nháp đã xóa');
    expect(html).toContain('data-testid="timesheet-open-finance-draft-btn"');
    expect(html).toContain('data-testid="timesheet-member-filter"');

    // Non-manager hides member selector and batch approve/reject buttons
    const memberHtml = renderToStaticMarkup(
      wrap(
        'en',
        <ProjectWeeklyTimesheetCard
          slug="demo-org"
          projectId={PROJECT_ID}
          projectCurrency="VND"
          canWrite
          canManageProject={false}
          currentUserId={USER_A_ID}
          tasks={[]}
          members={[]}
        />,
      ),
    );
    expect(memberHtml).toContain('Weekly timesheet (Mon to Sun)');
    expect(memberHtml).not.toContain('data-testid="timesheet-member-filter"');
    expect(memberHtml).not.toContain('data-testid="timesheet-batch-approve-btn"');
  });

  it('keeps ProjectTimeFinanceInvoiceDialog lazy when closed and fires zero Finance queries when Finance is OFF', () => {
    const approvedEntry = makeEntry({ approvalStatus: 'approved', durationMinutes: 120, hourlyRate: '500000.00' });

    // Closed: renders nothing, zero queries
    const closedHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeFinanceInvoiceDialog
          open={false}
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          entries={[approvedEntry]}
        />,
      ),
    );
    expect(closedHtml).toBe('');
    expect(testState.queryOptionsPaths).toEqual([]);

    // Finance OFF: renders legacy markTimeBilled fallback with ZERO legalEntities/parties queries
    testState.enabledModules = new Set(['projects']);
    const offHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeFinanceInvoiceDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          entries={[approvedEntry]}
        />,
      ),
    );
    expect(offHtml).toContain('data-testid="finance-dialog-off-form"');
    expect(offHtml).toContain('Ứng dụng Kế toán đang tắt');
    expect(offHtml).not.toContain('data-testid="finance-dialog-recovery-section"');
    expect(testState.queryOptionsPaths.some((p) => p.includes('legalEntities') || p.includes('parties'))).toBe(false);

    // Finance ON (VND): renders PartyCombobox, VAT/groupBy/date/ref, exact decimal.js preview, hides FX input
    testState.enabledModules = new Set(['projects', 'finance']);
    testState.queryOptionsPaths = [];
    const entities: LegalEntity[] = [
      {
        id: ENTITY_A_ID,
        name: 'Công ty TNHH Demo A',
        kind: 'company',
        taxCode: '0101234567',
        parentId: null,
        isDefault: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        id: ENTITY_B_ID,
        name: 'Chi nhánh Demo B',
        kind: 'branch',
        taxCode: '0101234567-001',
        parentId: ENTITY_A_ID,
        isDefault: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    testState.queryClient.setQueryData(orpc.legalEntities.list.queryOptions().queryKey, entities);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T10:00:00Z')); // 2026-12-31 VN -> 8% default
      const onVndHtml = renderToStaticMarkup(
        wrap(
          'vi',
          <ProjectTimeFinanceInvoiceDialog
            open
            onOpenChange={() => undefined}
            slug="demo-org"
            projectId={PROJECT_ID}
            projectCurrency="VND"
            defaultClientPartyId={PARTY_ID}
            entries={[approvedEntry]}
            recoverableDraftEntries={[makeEntry({ id: '01900000-0000-7000-8000-000000004099', financeDraftId: DRAFT_ID })]}
          />,
        ),
      );
      expect(onVndHtml).toContain('data-testid="finance-dialog-form"');
      expect(onVndHtml).toContain('data-testid="finance-draft-party-combobox"');
      expect(onVndHtml).toContain('data-testid="finance-draft-vat-select"');
      expect(onVndHtml).toContain('data-testid="finance-draft-entity-select"');
      expect(onVndHtml).toContain('data-testid="finance-preview-subtotal"');
      expect(onVndHtml).toContain('1.000.000 VND');
      expect(onVndHtml).toContain('1.080.000 VND');
      expect(onVndHtml).toContain('data-testid="finance-dialog-recovery-section"');
      expect(onVndHtml).not.toContain('data-testid="finance-draft-exchange-rate-input"');

      vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 VN -> 10% default
      const onVnd2027Html = renderToStaticMarkup(
        wrap(
          'vi',
          <ProjectTimeFinanceInvoiceDialog
            open
            onOpenChange={() => undefined}
            slug="demo-org"
            projectId={PROJECT_ID}
            projectCurrency="VND"
            defaultClientPartyId={PARTY_ID}
            entries={[approvedEntry]}
            recoverableDraftEntries={[makeEntry({ id: '01900000-0000-7000-8000-000000004099', financeDraftId: DRAFT_ID })]}
          />,
        ),
      );
      expect(onVnd2027Html).toContain('1.000.000 VND');
      expect(onVnd2027Html).toContain('1.100.000 VND');
    } finally {
      vi.useRealTimers();
    }

    // Finance ON (USD): renders FX input and exchange_rate_required preview error
    const onUsdHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeFinanceInvoiceDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          projectCurrency="USD"
          entries={[makeEntry({ approvalStatus: 'approved', durationMinutes: 60, hourlyRate: '100.00' })]}
        />,
      ),
    );
    expect(onUsdHtml).toContain('data-testid="finance-draft-exchange-rate-input"');
    expect(onUsdHtml).toContain('data-testid="finance-preview-error"');
  });

  it('enforces lazy mount, manager-only, HR-OFF zero-query guard, active contractors, and TT111 note on ProjectTimeHrPayoutDialog', () => {
    const approvedA = makeEntry({
      id: '01900000-0000-7000-8000-000000005001',
      approvalStatus: 'approved',
      userId: USER_A_ID,
      userDisplayName: 'Minh Anh',
      durationMinutes: 420,
      costRate: '300000.0000',
    });
    const approvedB = makeEntry({
      id: '01900000-0000-7000-8000-000000005002',
      approvalStatus: 'approved',
      userId: USER_B_ID,
      userDisplayName: 'Quốc Huy',
      durationMinutes: 60,
      costRate: '300000.0000',
    });

    // Closed: renders nothing, zero queries
    expect(
      renderToStaticMarkup(
        wrap(
          'vi',
          <ProjectTimeHrPayoutDialog
            open={false}
            onOpenChange={() => undefined}
            slug="demo-org"
            projectId={PROJECT_ID}
            canManageProject
            entries={[approvedA]}
          />,
        ),
      ),
    ).toBe('');
    expect(testState.queryOptionsPaths).toEqual([]);

    // HR OFF: zero orpc.hr.* queries
    testState.enabledModules = new Set(['projects']);
    const hrOffHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeHrPayoutDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          canManageProject
          entries={[approvedA]}
        />,
      ),
    );
    expect(hrOffHtml).toContain('data-testid="hr-dialog-off-state"');
    expect(testState.queryOptionsPaths.some((p) => p.startsWith('hr.'))).toBe(false);

    // Non-manager: blocked with zero orpc.hr.* queries
    testState.enabledModules = new Set(['projects', 'hr']);
    testState.queryOptionsPaths = [];
    const nonMgrHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeHrPayoutDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          canManageProject={false}
          entries={[approvedA]}
        />,
      ),
    );
    expect(nonMgrHtml).toContain('data-testid="hr-dialog-manager-only"');
    expect(testState.queryOptionsPaths.some((p) => p.startsWith('hr.'))).toBe(false);

    // Manager + HR ON: loads active contractors, renders costFunction options, gross preview & TT111 note
    const contractors: HrContractorSummary[] = [
      {
        id: CONTRACTOR_ID,
        legalEntityId: ENTITY_A_ID,
        displayName: 'Trần Gia Bảo',
        residencyStatus: 'resident',
        serviceCategory: 'Thiết kế',
        email: 'ctv.bao@example.com',
        phone: null,
        bankCode: 'VCB',
        bankAccountMasked: '****1234',
        hasNationalId: true,
        hasTaxCode: true,
        hasBankAccount: true,
        status: 'active',
        endedOn: null,
        erased: false,
        erasedAt: null,
        notes: null,
        activeCommitmentYears: [2026],
        latestPayoutDate: null,
        retentionUntil: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    testState.queryClient.setQueryData(
      orpc.hr.contractors.list.queryOptions({ input: { status: 'active', limit: 200 } }).queryKey,
      contractors,
    );
    const hrOnHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeHrPayoutDialog
          open
          onOpenChange={() => undefined}
          slug="demo-org"
          projectId={PROJECT_ID}
          canManageProject
          projectCurrency="VND"
          entries={[approvedA, approvedB]}
        />,
      ),
    );
    expect(hrOnHtml).toContain('data-testid="hr-dialog-form"');
    expect(hrOnHtml).toContain('data-testid="hr-contractor-select"');
    expect(hrOnHtml).toContain('Trần Gia Bảo');
    expect(hrOnHtml).toContain('data-testid="hr-cost-function-select"');
    expect(hrOnHtml).toContain('data-testid="hr-preview-gross-vnd"');
    expect(hrOnHtml).toContain('2.100.000 VND');
    expect(hrOnHtml).toContain('data-testid="hr-tt111-note"');
    expect(hrOnHtml).toContain('Thông tư 111/2013');
    // Multi-user batching offers quick single-user filter buttons
    expect(hrOnHtml).toContain(`data-testid="hr-select-user-${USER_A_ID}"`);
    expect(hrOnHtml).toContain(`data-testid="hr-select-user-${USER_B_ID}"`);
  });

  it('upgrades ProjectTimeTab & TimeEntryRow with approval badges, rejection note, handoff badges, and edit/delete locks', () => {
    const tz = browserTimeZone();
    const draftEntry = makeEntry({
      id: '01900000-0000-7000-8000-000000006001',
      approvalStatus: 'draft',
      rejectionNote: 'Cần bổ sung mô tả công việc',
      billedAt: null,
      financeDraftId: null,
      hrContractorPayoutId: null,
    });
    const lockedEntry = makeEntry({
      id: '01900000-0000-7000-8000-000000006002',
      approvalStatus: 'approved',
      billedAt: '2026-12-14T11:00:00.000Z',
      invoiceRef: 'TIME-20261214',
      financeDraftId: DRAFT_ID,
      hrContractorPayoutId: PAYOUT_ID,
    });

    const summary: ProjectTimeSummaryResult = {
      projectId: PROJECT_ID,
      timeZone: tz,
      canWrite: true,
      canManageProject: true,
      projectCurrency: 'VND',
      defaultHourlyCostRate: '300000.0000',
      activeTimer: null,
      totals: {
        entryCount: 2,
        totalMinutes: 240,
        billableMinutes: 240,
        nonBillableMinutes: 0,
        totalHours: '4.00',
        billableHours: '4.00',
        nonBillableHours: '0.00',
        billableAmount: '2000000.00',
        unbilledBillableMinutes: 120,
        unbilledBillableAmount: '1000000.00',
      },
      byTask: [],
      byMember: [],
      entries: [draftEntry, lockedEntry],
      totalEntries: 2,
      hasMore: false,
    };

    testState.timeSummary = summary;
    testState.queryClient.setQueryData(
      orpc.projects.timeSummary.queryOptions({
        input: { projectId: PROJECT_ID, timeZone: tz, limit: 50, offset: 0 },
      }).queryKey,
      summary,
    );

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectTimeTab
          slug="demo-org"
          projectId={PROJECT_ID}
          canWrite
          currentUserId={USER_A_ID}
          tasks={[]}
          members={[]}
        />,
      ),
    );

    expect(html).toContain('data-testid="project-weekly-timesheet-card"');
    expect(html).toContain('data-testid="project-time-create-invoice-draft"');
    expect(html).toContain('data-testid="project-time-handoff-hr-payout"');
    expect(html).toContain('data-testid="time-entry-approval-draft"');
    expect(html).toContain('data-testid="time-entry-approval-approved"');
    expect(html).toContain('data-testid="time-entry-rejection-note"');
    expect(html).toContain('Cần bổ sung mô tả công việc');
    expect(html).toContain('data-testid="time-entry-finance-draft-badge"');
    expect(html).toContain('data-testid="time-entry-hr-payout-badge"');
    expect(html).toContain('data-testid="time-entry-locked-hint"');
    // Locked entry edit button is disabled; draft entry edit button is enabled
    expect(html).toMatch(new RegExp(`disabled=""[^>]*data-testid="edit-time-entry-${lockedEntry.id}"|data-testid="edit-time-entry-${lockedEntry.id}"[^>]*disabled=""`));
    expect(html).not.toMatch(new RegExp(`disabled=""[^>]*data-testid="edit-time-entry-${draftEntry.id}"|data-testid="edit-time-entry-${draftEntry.id}"[^>]*disabled=""`));
  });
});

describe('Wave 33D S2 i18n VI/EN parity & copy guards (#10463)', () => {
  function flattenKeys(obj: unknown, prefix = ''): Record<string, string> {
    const out: Record<string, string> = {};
    if (typeof obj === 'string') {
      out[prefix] = obj;
      return out;
    }
    if (obj && typeof obj === 'object') {
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        Object.assign(out, flattenKeys(v, prefix ? `${prefix}.${k}` : k));
      }
    }
    return out;
  }

  it('maintains 1:1 VI/EN key parity with zero em/en dashes and zero literal coworker names', () => {
    const viTime = viMessages.projects.time;
    const enTime = en.projects.time;

    const viFlat = flattenKeys({
      approvalStatusBadges: viTime.approvalStatusBadges,
      rejectionNotePrefix: viTime.rejectionNotePrefix,
      financeDraftLinkedBadge: viTime.financeDraftLinkedBadge,
      hrPayoutLinkedBadge: viTime.hrPayoutLinkedBadge,
      handoffHrPayoutBtn: viTime.handoffHrPayoutBtn,
      lockedEntryHint: viTime.lockedEntryHint,
      timesheet: viTime.timesheet,
      financeDialog: viTime.financeDialog,
      hrDialog: viTime.hrDialog,
    });
    const enFlat = flattenKeys({
      approvalStatusBadges: enTime.approvalStatusBadges,
      rejectionNotePrefix: enTime.rejectionNotePrefix,
      financeDraftLinkedBadge: enTime.financeDraftLinkedBadge,
      hrPayoutLinkedBadge: enTime.hrPayoutLinkedBadge,
      handoffHrPayoutBtn: enTime.handoffHrPayoutBtn,
      lockedEntryHint: enTime.lockedEntryHint,
      timesheet: enTime.timesheet,
      financeDialog: enTime.financeDialog,
      hrDialog: enTime.hrDialog,
    });

    expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());

    const forbiddenCoworkerRe = /\b(Vy|Ly|Uy|Dy|My|Ty)\b/;
    for (const [key, val] of [...Object.entries(viFlat), ...Object.entries(enFlat)]) {
      expect(val, `em/en dash in ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(val, `literal coworker name in ${key}`).not.toMatch(forbiddenCoworkerRe);
    }
  });
});
