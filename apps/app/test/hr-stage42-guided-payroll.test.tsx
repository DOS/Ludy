// SPDX-License-Identifier: AGPL-3.0-only
// Stage 42 S42-3 (#12352, docs/plan/payroll.md section 44):
// Web unit, SSR, and mounted DOM tests for the 3-Step Guided Payroll Run Wizard on /hr/payroll
// (VN + Global), mode switcher + URL deep-links, AI-off parity, MFA approve -> publish retry chain,
// inline quick-adjust, #1210 Vy-only compliance, accessibility, and vi/en i18n parity.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrPayrollGuidedAiStatusResult,
  type HrPayrollGuidedBriefResult,
  type HrPayrollGuidedStateResult,
  type HrPayrollGuidedSyncAllResult,
  type HrRunSheet,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

const apiMocks = vi.hoisted(() => ({
  runsOpen: vi.fn(),
  runsApprove: vi.fn(),
  linesSetInputs: vi.fn(),
  guidedSyncAll: vi.fn(),
  guidedPublishPayslips: vi.fn(),
  guidedBrief: vi.fn(),
  pendingQueries: new Set<string>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
    createElement('a', { href: typeof to === 'string' ? to : '#', ...rest }, children),
  useParams: () => ({ slug: 'demo-org' }),
  useRouter: () => ({ navigate: vi.fn() }),
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: ({
    action,
    onVerified,
    onCancel,
  }: {
    action: string;
    onVerified: () => void;
    onCancel?: () => void;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'mock-step-up-prompt' },
      createElement('span', null, action),
      createElement(
        'button',
        { type: 'button', 'data-testid': 'mock-step-up-verify', onClick: onVerified },
        'Verify MFA',
      ),
      createElement(
        'button',
        { type: 'button', 'data-testid': 'mock-step-up-cancel', onClick: onCancel },
        'Cancel',
      ),
    ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'] }),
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
      [k: string]: unknown;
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
  cache.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          const joined = path.join('.');
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () =>
              apiMocks.pendingQueries.has(joined)
                ? new Promise(() => undefined)
                : Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        payroll: {
          runs: {
            open: apiMocks.runsOpen,
            approve: apiMocks.runsApprove,
          },
          lines: {
            setInputs: apiMocks.linesSetInputs,
          },
          guided: {
            syncAll: apiMocks.guidedSyncAll,
            publishPayslips: apiMocks.guidedPublishPayslips,
            brief: apiMocks.guidedBrief,
          },
        },
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    queryClient: cache.current,
    getCurrentOrg: () => 'demo-org',
    errorMessage: (e: unknown) =>
      e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message) : String(e),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
  };
});

const {
  HrGuidedPayrollWizard,
  buildEmployeesMissingDocsHref,
  buildScheduledPayChangesHref,
  buildQuickAdjustInputsPayload,
  filterGuidedVarianceRows,
  formatGuidedSignedMoney,
  formatGuidedSignedPercent,
  isGuidedVarianceOutlier,
  resolveDefaultPayrollMode,
  resolvePayrollGuidedSearch,
} = await import('../src/components/hr/HrGuidedPayrollWizard.tsx');
const { HrPayrollContent } = await import('../src/routes/hr-payroll.tsx');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { formatHrMoney } = await import('../src/lib/hr-currency.ts');

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const fakeInputValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function typeFakeInput(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeInputValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

const LE_ID = '00000000-0000-7000-8000-000000004201';
const RUN_VN = '00000000-0000-7000-8000-000000004211';
const RUN_GLOBAL = '00000000-0000-7000-8000-000000004212';
const LINE_1 = '00000000-0000-7000-8000-000000004221';
const LINE_2 = '00000000-0000-7000-8000-000000004222';
const EMP_1 = '00000000-0000-7000-8000-000000004231';
const EMP_2 = '00000000-0000-7000-8000-000000004232';
const FINGERPRINT = 'a'.repeat(64);

function renderUi(
  ui: ReactNode,
  options: { locale?: 'vi' | 'en'; currency?: string } = {},
): string {
  setActiveLocale(options.locale ?? 'vi');
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <OrgCurrencyProvider currency={options.currency ?? 'VND'}>{ui}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function makeVnState(overrides: Partial<HrPayrollGuidedStateResult> = {}): HrPayrollGuidedStateResult {
  return {
    legalEntityId: LE_ID,
    employerName: 'Cong ty TNHH Minh Phat',
    month: '2026-12',
    recommendedStep: 2,
    inputs: {
      run: {
        runId: RUN_VN,
        status: 'draft',
        month: '2026-12',
        currency: 'VND',
        localizationPack: 'vn',
        fingerprint: FINGERPRINT,
        workingDays: '22',
        approvable: true,
        obstacles: [],
        approvedAt: null,
        headcount: 2,
      },
      sources: {
        timesheetStatus: 'locked',
        leaveApproved: 3,
        leavePending: 1,
        overtimeApproved: 4,
        overtimePending: 0,
        stage6bPendingSync: 1,
        stage8cAllowances: 2,
        attendancePayReady: true,
        unsyncedCommissions: 2,
        globalDeductionRulesCount: 0,
        scheduledPayChangesDue: 0,
      },
      onboardingBlockers: [
        {
          employeeId: EMP_2,
          displayName: 'Tran Thi Binh',
          payrollBlockingMissing: ['bankPayout', 'taxCode'],
          completenessDone: 5,
          completenessTotal: 8,
        },
      ],
      onboardingBlockersTotal: 1,
      onboardingBlockersTruncated: false,
    },
    variance: {
      hasRun: true,
      baselineRunId: '00000000-0000-7000-8000-000000004210',
      baselineMonth: '2026-11',
      totals: {
        gross: { current: '55000000', baseline: '45000000', deltaAmount: '10000000', deltaPercent: '22.2' },
        net: { current: '46200000', baseline: '38000000', deltaAmount: '8200000', deltaPercent: '21.6' },
        employerCost: { current: '66825000', baseline: '54675000', deltaAmount: '12150000', deltaPercent: '22.2' },
        employeeInsurance: { current: '5775000', baseline: '4725000', deltaAmount: '1050000', deltaPercent: '22.2' },
        pit: { current: '3025000', baseline: '2275000', deltaAmount: '750000', deltaPercent: '33.0' },
      },
      headcount: {
        current: 2,
        baseline: 1,
        joiners: 1,
        leavers: 0,
        unchanged: 1,
        flaggedCount: 1,
      },
      rows: [
        {
          lineId: LINE_1,
          employeeId: EMP_1,
          employeeName: 'Nguyen Van An',
          currentGross: '35000000',
          currentNet: '29200000',
          priorNet: '23000000',
          deltaNet: '6200000',
          deltaPercent: '27.0',
          componentDeltas: {
            baseWage: '0',
            allowances: '0',
            overtimeAndNight: '0',
            bonusAndRetro: '7000000',
            leaveAndBhxhReduction: '0',
            pitAndInsurance: '-800000',
            deductionsAndAdvance: '0',
          },
          reasons: ['bonus_or_retro', 'net_jump_over_20pct'],
          flags: ['check_overtime_cap'],
          editable: true,
        },
        {
          lineId: LINE_2,
          employeeId: EMP_2,
          employeeName: 'Tran Thi Binh',
          currentGross: '20000000',
          currentNet: '17000000',
          priorNet: '0',
          deltaNet: '17000000',
          deltaPercent: null,
          componentDeltas: {
            baseWage: '20000000',
            allowances: '0',
            overtimeAndNight: '0',
            bonusAndRetro: '0',
            leaveAndBhxhReduction: '0',
            pitAndInsurance: '-3000000',
            deductionsAndAdvance: '0',
          },
          reasons: ['new_hire'],
          flags: [],
          editable: true,
        },
      ],
      totalRowCount: 2,
      truncated: false,
      checks: [
        {
          code: 'guided_unsynced_inputs',
          severity: 'warn',
          count: 3,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Con 3 nguon dau vao chua dong bo (1 tam ung, 2 hoa hong).',
          summaryEn: '3 unsynced input items remain (1 advance, 2 commissions).',
        },
        {
          code: 'guided_onboarding_payroll_blockers',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E2'],
          summaryVi: '1 nhan su thieu thong tin ho so chan tinh luong (E2).',
          summaryEn: '1 employee has payroll-blocking onboarding gaps (E2).',
        },
        {
          code: 'guided_variance_outlier',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E1'],
          summaryVi: '1 dong luong bien dong thuc linh >= 20% (E1).',
          summaryEn: '1 payroll line has >= 20% net variance (E1).',
        },
        {
          code: 'guided_compliance_blockers',
          severity: 'info',
          count: 0,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Khong co dong luong bi tu choi hay quy tac chan.',
          summaryEn: 'No refused payroll lines or blocking rules.',
        },
      ],
    },
    finalize: {
      canApprove: true,
      requiresFlagAck: true,
      flaggedCount: 1,
      staleCount: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      payslips: {
        receipts: { eligibleCount: 2, publishedCount: 0, viewedCount: 0, confirmedCount: 0, disputedCount: 0 },
        email: { totalEligible: 2, readyToSend: 1, queued: 0, sent: 0, failed: 0, skippedNoEmail: 1 },
        chat: { enabledChannelsCount: 1, eligibleCount: 2, optedInCount: 1, notifiedCount: 0 },
      },
      payout: {
        showVietQr: true,
        payableCount: 2,
        bankReadyCount: 1,
        missingBankCount: 1,
        financeInstalled: true,
        glPosted: false,
      },
    },
    ...overrides,
  };
}

function makeGlobalState(overrides: Partial<HrPayrollGuidedStateResult> = {}): HrPayrollGuidedStateResult {
  return {
    legalEntityId: LE_ID,
    employerName: 'Acme US Inc.',
    month: '2026-12',
    recommendedStep: 1,
    inputs: {
      run: {
        runId: RUN_GLOBAL,
        status: 'draft',
        month: '2026-12',
        currency: 'USD',
        localizationPack: 'global',
        fingerprint: FINGERPRINT,
        workingDays: '22',
        approvable: true,
        obstacles: [],
        approvedAt: null,
        headcount: 2,
      },
      sources: {
        timesheetStatus: 'locked',
        leaveApproved: 1,
        leavePending: 0,
        overtimeApproved: 2,
        overtimePending: 0,
        stage6bPendingSync: 0,
        stage8cAllowances: 1,
        attendancePayReady: false,
        unsyncedCommissions: 0,
        globalDeductionRulesCount: 2,
        scheduledPayChangesDue: 0,
      },
      onboardingBlockers: [
        {
          employeeId: EMP_2,
          displayName: 'Sarah Lee',
          payrollBlockingMissing: ['bankPayout', 'taxCode'],
          completenessDone: 6,
          completenessTotal: 8,
        },
      ],
      onboardingBlockersTotal: 1,
      onboardingBlockersTruncated: false,
    },
    variance: {
      hasRun: true,
      baselineRunId: null,
      baselineMonth: null,
      totals: {
        gross: { current: '12500.00', baseline: '10000.00', deltaAmount: '2500.00', deltaPercent: '25.0' },
        net: { current: '11250.00', baseline: '9000.00', deltaAmount: '2250.00', deltaPercent: '25.0' },
        employerCost: { current: '12500.00', baseline: '10000.00', deltaAmount: '2500.00', deltaPercent: '25.0' },
        employeeInsurance: { current: '0.00', baseline: '0.00', deltaAmount: '0.00', deltaPercent: null },
        pit: { current: '1250.00', baseline: '1000.00', deltaAmount: '250.00', deltaPercent: '25.0' },
      },
      headcount: {
        current: 2,
        baseline: 2,
        joiners: 0,
        leavers: 0,
        unchanged: 2,
        flaggedCount: 0,
      },
      rows: [
        {
          lineId: LINE_1,
          employeeId: EMP_1,
          employeeName: 'Alice Morgan',
          currentGross: '7500.00',
          currentNet: '6750.00',
          priorNet: '5400.00',
          deltaNet: '1350.00',
          deltaPercent: '25.0',
          componentDeltas: {
            baseWage: '1500.00',
            allowances: '0.00',
            overtimeAndNight: '0.00',
            bonusAndRetro: '0.00',
            leaveAndBhxhReduction: '0.00',
            pitAndInsurance: '-150.00',
            deductionsAndAdvance: '0.00',
          },
          reasons: ['base_wage_change', 'net_jump_over_20pct'],
          flags: [],
          editable: true,
        },
      ],
      totalRowCount: 1,
      truncated: false,
      checks: [
        {
          code: 'guided_unsynced_inputs',
          severity: 'info',
          count: 0,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Da dong bo tat ca dau vao.',
          summaryEn: 'All input sources are synced.',
        },
        {
          code: 'guided_onboarding_payroll_blockers',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E2'],
          summaryVi: '1 nhan su thieu tai khoan ngan hang (E2).',
          summaryEn: '1 employee is missing bank payout details (E2).',
        },
        {
          code: 'guided_variance_outlier',
          severity: 'warn',
          count: 1,
          llmCost: 0,
          aliases: ['E1'],
          summaryVi: '1 dong luong bien dong >= 20% (E1).',
          summaryEn: '1 employee line moved by >= 20% (E1).',
        },
        {
          code: 'guided_compliance_blockers',
          severity: 'info',
          count: 0,
          llmCost: 0,
          aliases: [],
          summaryVi: 'Khong co loi chan.',
          summaryEn: 'No blocking compliance errors.',
        },
      ],
    },
    finalize: {
      canApprove: true,
      requiresFlagAck: false,
      flaggedCount: 0,
      staleCount: 0,
      refusedCount: 0,
      blockingRulesCount: 0,
      payslips: {
        receipts: { eligibleCount: 2, publishedCount: 0, viewedCount: 0, confirmedCount: 0, disputedCount: 0 },
        email: { totalEligible: 2, readyToSend: 2, queued: 0, sent: 0, failed: 0, skippedNoEmail: 0 },
        chat: { enabledChannelsCount: 0, eligibleCount: 2, optedInCount: 0, notifiedCount: 0 },
      },
      payout: {
        showVietQr: false,
        payableCount: 2,
        bankReadyCount: 2,
        missingBankCount: 0,
        financeInstalled: true,
        glPosted: true,
      },
    },
    ...overrides,
  };
}

function makeSheetOverride(): HrRunSheet {
  return {
    run: {
      id: RUN_VN,
      month: '2026-12',
      status: 'draft',
      legalEntityId: LE_ID,
      employerName: 'Cong ty TNHH Minh Phat',
      workingDays: '22',
      currency: 'VND',
      localizationPack: 'vn',
      approvedAt: null,
      paidAt: null,
      closedAt: null,
    },
    fingerprint: FINGERPRINT,
    approvable: true,
    obstacles: [],
    blocking: [],
    rules: [],
    totals: {
      gross: '55000000',
      employeeInsurance: '5775000',
      employerInsurance: '11825000',
      unionFee: '0',
      taxableIncome: '40000000',
      pit: '3025000',
      net: '46200000',
      employerCost: '66825000',
    },
    lines: [
      {
        id: LINE_1,
        employeeId: EMP_1,
        employeeName: 'Nguyen Van An',
        kind: 'pay',
        status: 'calculated',
        adjustsRunId: null,
        adjustsMonth: null,
        note: null,
        inputs: {
          allowances: [{ label: 'Meal', amount: '730000', type: 'meal_cash', namedInContract: true }],
          otherRegularPay: '0',
          voluntaryPension: '0',
          commitment: false,
          insured: null,
          contractTermMonths: null,
          withholdingRequested: false,
          leaveCategory: 'standard',
          standardAnnualDays: null,
          unpaidLeaveDays: '0',
          unpaidLeaveFromLedger: true,
          daysNotEmployed: '0',
          workedHours: null,
          pieceCount: null,
          sicknessBhxhDays: '0',
          sicknessBhxhFromLedger: null,
          maternityBhxhDays: '0',
          maternityBhxhFromLedger: null,
          overtime: [{ dayKind: 'normal_day', night: false, hours: '5' }],
          overtimeFromRequests: true,
          nightHours: '0',
          bonus: '7000000',
          retroPay: '0',
          retroPayFromAdjustments: null,
          expenseReimbursement: '0',
          expenseReimbursementFromExpenses: null,
          advance: '1000000',
          advanceFromRequests: true,
          offsetDeduction: '0',
          offsetFromAdjustments: null,
          deductions: [],
        },
        figures: {
          gross: '35000000',
          employeeInsurance: '3675000',
          employerInsurance: '7525000',
          unionFee: '0',
          taxableIncome: '25000000',
          pit: '2125000',
          net: '29200000',
          employerCost: '42525000',
        },
        breakdown: null,
        checks: [],
        flags: ['check_overtime_cap'],
        refusal: null,
        exceededAnnualDays: null,
        stage6bManualOverrides: [],
      },
    ],
  } as unknown as HrRunSheet;
}

function collectLeafStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof obj === 'string') {
    out[prefix] = obj;
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${key}` : key;
      Object.assign(out, collectLeafStrings(val, next));
    }
  }
  return out;
}

function extractPlaceholders(str: string): string[] {
  const matches = str.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

describe('Stage 42 S42-3 Web 3-Step Guided Payroll Run Wizard (#12352)', () => {
  beforeEach(() => {
    cache.current.clear();
    apiMocks.pendingQueries.clear();
    vi.resetAllMocks();
  });

  describe('1. Pure helpers (URL deep-link, default mode, variance filters, decimal math, quick adjust)', () => {
    it('parses ?mode=guided&step=1|2|3&runId=<uuid> cleanly and ignores invalid values', () => {
      expect(resolvePayrollGuidedSearch(`?mode=guided&step=2&runId=${RUN_VN}`)).toEqual({
        mode: 'guided',
        step: 2,
        runId: RUN_VN,
      });
      expect(resolvePayrollGuidedSearch('?step=3')).toEqual({
        mode: 'guided',
        step: 3,
        runId: null,
      });
      expect(resolvePayrollGuidedSearch('?mode=advanced&step=99&runId=not-a-uuid')).toEqual({
        mode: 'advanced',
        step: null,
        runId: null,
      });
      expect(resolvePayrollGuidedSearch('')).toEqual({
        mode: null,
        step: null,
        runId: null,
      });
    });

    it('defaults to guided when draft exists or current month is unclosed, else advanced', () => {
      expect(resolveDefaultPayrollMode([], '2026-12')).toBe('guided');
      expect(resolveDefaultPayrollMode([{ month: '2026-12', status: 'draft' }], '2026-12')).toBe('guided');
      expect(resolveDefaultPayrollMode([{ month: '2026-11', status: 'approved' }], '2026-12')).toBe('guided');
      expect(resolveDefaultPayrollMode([{ month: '2026-12', status: 'approved' }], '2026-12')).toBe('advanced');
      expect(resolveDefaultPayrollMode([{ month: '2026-12', status: 'closed' }], '2026-12')).toBe('advanced');
    });

    it('detects outliers >= 20% with exact decimal math and filters variance rows accurately', () => {
      const state = makeVnState();
      const [row1, row2] = state.variance.rows;
      expect(isGuidedVarianceOutlier(row1!)).toBe(true);
      expect(isGuidedVarianceOutlier(row2!)).toBe(false);
      expect(
        isGuidedVarianceOutlier({
          ...row2!,
          priorNet: '10000',
          deltaNet: '-2000',
          deltaPercent: '-20.0',
          reasons: [],
        }),
      ).toBe(true);
      expect(
        isGuidedVarianceOutlier({
          ...row2!,
          priorNet: '10000',
          deltaNet: '1999',
          deltaPercent: '20.0',
          reasons: [],
        }),
      ).toBe(false);
      expect(
        isGuidedVarianceOutlier({
          ...row2!,
          priorNet: '0',
          deltaNet: '1000',
          deltaPercent: null,
          reasons: ['refused_line'],
        }),
      ).toBe(true);

      expect(filterGuidedVarianceRows(state.variance.rows, 'all', '')).toHaveLength(2);
      expect(filterGuidedVarianceRows(state.variance.rows, 'outliers', '')).toHaveLength(1);
      expect(filterGuidedVarianceRows(state.variance.rows, 'flagged', '')).toHaveLength(1);
      expect(filterGuidedVarianceRows(state.variance.rows, 'joiners_leavers', '')).toHaveLength(1);
      expect(filterGuidedVarianceRows(state.variance.rows, 'all', 'binh')).toHaveLength(1);
    });

    it('formats signed money and percent strings without JS float math', () => {
      const fmtUsd = (v: string | null | undefined, c?: string) =>
        formatHrMoney(v ?? '0', { currency: c ?? 'USD', locale: 'en' });
      expect(formatGuidedSignedMoney(fmtUsd, '2500.50', 'USD')).toBe(`+${fmtUsd('2500.50', 'USD')}`);
      expect(formatGuidedSignedMoney(fmtUsd, '-150.25', 'USD')).toBe(`-${fmtUsd('150.25', 'USD')}`);
      expect(formatGuidedSignedMoney(fmtUsd, '0', 'USD')).toBe(fmtUsd('0', 'USD'));
      expect(formatGuidedSignedPercent('22.5')).toBe('+22.5%');
      expect(formatGuidedSignedPercent('-12.0')).toBe('-12.0%');
      expect(formatGuidedSignedPercent('0')).toBe('0.0%');
      expect(formatGuidedSignedPercent(null)).toBeNull();
    });

    it('builds quick-adjust inputs payload preserving existing allowances/overtime and setting override provenance', () => {
      const sheet = makeSheetOverride();
      const existing = sheet.lines[0]!.inputs as Record<string, unknown>;
      const initial = {
        bonus: '7000000',
        unpaidLeaveDays: '0',
        advance: '1000000',
        retroPay: '0',
        offsetDeduction: '0',
      };
      const payload = buildQuickAdjustInputsPayload(
        existing,
        { ...initial, bonus: '8500000', unpaidLeaveDays: '1.5' },
        initial,
        'VND',
        'en',
      );
      expect(payload).not.toBeNull();
      expect(payload?.bonus).toBe('8500000');
      expect(payload?.unpaidLeaveDays).toBe('1.5');
      expect(payload?.unpaidLeaveFromLedger).toBe(false);
      expect(payload?.unpaidLeaveManualOverride).toBe(true);
      expect(payload?.advanceFromRequests).toBe(true);
      expect(payload?.allowances).toHaveLength(1);
      expect(payload?.overtime).toHaveLength(1);

      expect(
        buildQuickAdjustInputsPayload(
          existing,
          { ...initial, unpaidLeaveDays: 'abc' },
          initial,
          'VND',
          'en',
        ),
      ).toBeNull();

      // Untouched legacy fractional VND amounts must remain valid and preserve original string
      const legacyExisting = { ...existing, advance: '333333.5' };
      const legacyInitial = { ...initial, advance: '333333.5' };
      const legacyPayload = buildQuickAdjustInputsPayload(
        legacyExisting,
        { ...legacyInitial, bonus: '9000000' },
        legacyInitial,
        'VND',
        'en',
      );
      expect(legacyPayload).not.toBeNull();
      expect(legacyPayload?.bonus).toBe('9000000');
      expect(legacyPayload?.advance).toBe('333333.5');
      expect(legacyPayload?.advanceFromRequests).toBe(true);

      // Untouched unpaidLeaveDays must preserve freshly synced existingInputs value (never revert to stale initial)
      const syncedExisting = { ...existing, unpaidLeaveDays: '2', unpaidLeaveFromLedger: true };
      const syncedPayload = buildQuickAdjustInputsPayload(
        syncedExisting,
        { ...initial, bonus: '9500000' },
        initial,
        'VND',
        'en',
      );
      expect(syncedPayload).not.toBeNull();
      expect(syncedPayload?.bonus).toBe('9500000');
      expect(syncedPayload?.unpaidLeaveDays).toBe('2');
      expect(syncedPayload?.unpaidLeaveFromLedger).toBe(true);
      expect(syncedPayload?.unpaidLeaveManualOverride).toBeUndefined();
    });

    it('builds /hr/employees?missing=payroll_blocking deep-link cleanly', () => {
      expect(buildEmployeesMissingDocsHref('demo-org')).toBe(
        '/demo-org/hr/employees?missing=payroll_blocking',
      );
      expect(buildEmployeesMissingDocsHref('')).toBe('/hr/employees?missing=payroll_blocking');
    });
  });

  describe('2. Step 1 (Prepare & Sync): VN + Global parity, onboarding blockers, Sync All & frozen 409', () => {
    it('renders VN Step 1 with onboarding blockers link, VN source cards, and missing-run Open Draft CTA', () => {
      const missingState = makeVnState({
        recommendedStep: 1,
        inputs: {
          ...makeVnState().inputs,
          run: {
            ...makeVnState().inputs.run,
            runId: null,
            status: 'missing',
            fingerprint: null,
            headcount: 0,
          },
        },
      });
      const html = renderUi(
        <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={1} stateOverride={missingState} />,
        { locale: 'vi', currency: 'VND' },
      );
      expect(html).toContain('data-testid="hr-guided-missing-run-callout"');
      expect(html).toContain('data-testid="hr-guided-open-draft-btn"');
      expect(html).toContain('data-testid="hr-guided-onboarding-blockers"');
      expect(html).toContain('/demo-org/hr/employees?missing=payroll_blocking');
      expect(html).toContain('Tran Thi Binh');
      expect(html).toContain('data-testid="hr-guided-source-attendance-pay"');
      expect(html).toContain('data-testid="hr-guided-source-commissions"');
      expect(html).not.toContain('data-testid="hr-guided-source-global-deductions"');
    });

    it('renders Global Step 1 in USD with voluntary deduction rules and zero VN-only labels', () => {
      const globalState = makeGlobalState();
      const html = renderUi(
        <HrGuidedPayrollWizard
          orgSlug="acme-us"
          initialStep={1}
          isGlobalOrg={true}
          orgCurrency="USD"
          isOwnerOrAdmin={true}
          onOpenDeductionRules={() => undefined}
          stateOverride={globalState}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('Global Mode');
      expect(html).toContain('USD (2 dp)');
      expect(html).toContain('data-testid="hr-guided-source-global-deductions"');
      expect(html).toContain('data-testid="hr-guided-manage-deduction-rules-btn"');
      expect(html).not.toContain('data-testid="hr-guided-source-attendance-pay"');
      expect(html).not.toContain('data-testid="hr-guided-source-commissions"');
      expect(html).not.toContain('BHXH');
      expect(html).not.toContain('VietQR');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('₫');
      expect(html).not.toContain('MST');
    });

    it('invokes hr.payroll.guided.syncAll, preserves manual overrides note, and handles 409 conflict cleanly', async () => {
      const syncResponse: HrPayrollGuidedSyncAllResult = {
        runId: RUN_VN,
        legalEntityId: LE_ID,
        month: '2026-12',
        openedRun: false,
        fingerprint: FINGERPRINT,
        totalUpdatedLines: 4,
        totalSkippedManualOverrides: 1,
        sources: [
          { source: 'leave', status: 'synced', updatedLines: 2, skippedManualOverrides: 0 },
          { source: 'stage6b', status: 'synced', updatedLines: 1, skippedManualOverrides: 1 },
          { source: 'recalculate', status: 'synced', updatedLines: 1, skippedManualOverrides: 0 },
        ],
      };
      apiMocks.guidedSyncAll.mockResolvedValueOnce(syncResponse);

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={1} stateOverride={makeVnState()} />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const syncBtn = container.querySelector('[data-testid="hr-guided-sync-all-btn"]');
        expect(syncBtn).toBeTruthy();
        await act(async () => {
          syncBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        expect(apiMocks.guidedSyncAll).toHaveBeenCalledWith({ runId: RUN_VN });
        expect(container.querySelector('[data-testid="hr-guided-sync-result"]')).toBeTruthy();
        expect(container.querySelector('[data-testid="hr-guided-sync-overrides-note"]')?.textContent).toContain(
          '1',
        );

        // Next click triggers 409 frozen conflict
        apiMocks.guidedSyncAll.mockRejectedValueOnce({ status: 409, code: 'HR_RUN_FROZEN', message: 'frozen' });
        await act(async () => {
          syncBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-sync-conflict-alert"]')).toBeTruthy();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });
  });

  describe('3. Step 2 (Review & Ly Risk Checks): AI-off deterministic parity, brief fallback, filters, & inline quick-adjust', () => {
    it('renders all 4 deterministic llmCost:0 Ly checks immediately when AI is off, plus Global currency KPIs', () => {
      const aiOff: HrPayrollGuidedAiStatusResult = { aiStopped: true, aiBudgetSpent: false };
      const html = renderUi(
        <HrGuidedPayrollWizard
          orgSlug="acme-us"
          initialStep={2}
          isGlobalOrg={true}
          orgCurrency="USD"
          stateOverride={makeGlobalState()}
          aiStatusOverride={aiOff}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('data-testid="hr-guided-kpi-strip"');
      expect(html).toContain('$12,500.00');
      expect(html).toContain('$11,250.00');
      expect(html).toContain('Withholding tax');
      expect(html).toContain('data-testid="hr-guided-ly-ai-off-badge"');
      expect(html).toContain('data-testid="hr-guided-check-guided_unsynced_inputs"');
      expect(html).toContain('data-testid="hr-guided-check-guided_onboarding_payroll_blockers"');
      expect(html).toContain('data-testid="hr-guided-check-guided_variance_outlier"');
      expect(html).toContain('data-testid="hr-guided-check-guided_compliance_blockers"');
      expect(html).toContain('Generate pre-approval risk brief');
      expect(html).not.toContain('BHXH');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('Ask Ly');
    });

    it('generates Ly risk brief (AI-off fallback), filters rows, and submits inline quick-adjust live', async () => {
      const fallbackBrief: HrPayrollGuidedBriefResult = {
        runId: RUN_VN,
        month: '2026-12',
        currency: 'VND',
        localizationPack: 'vn',
        recommendedStep: 2,
        checks: makeVnState().variance.checks,
        summary: 'Deterministic summary: 1 outlier >= 20% and 1 onboarding blocker.',
        highlights: ['E1 moved +27.0% due to bonus.'],
        nextActions: ['Review E1 bonus before approval.'],
        ai: { ok: false, reason: 'off' },
        tainted: true,
        humanApprovalRequired: true,
      };
      apiMocks.guidedBrief.mockResolvedValueOnce(fallbackBrief);
      apiMocks.linesSetInputs.mockResolvedValueOnce({ runId: RUN_VN, lineId: LINE_1 });

      const onDataChanged = vi.fn();
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard
                    orgSlug="demo-org"
                    initialStep={2}
                    stateOverride={makeVnState()}
                    aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
                    sheetOverride={makeSheetOverride()}
                    onDataChanged={onDataChanged}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        // Click Generate pre-approval risk brief
        const briefBtn = container.querySelector('[data-testid="hr-guided-generate-brief-btn"]');
        await act(async () => {
          briefBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(apiMocks.guidedBrief).toHaveBeenCalledWith({ runId: RUN_VN, lang: 'en' });
        expect(container.querySelector('[data-testid="hr-guided-brief-summary"]')?.textContent).toContain(
          'Deterministic summary',
        );
        expect(container.querySelector('[data-testid="hr-guided-brief-mode-badge"]')?.textContent).toContain(
          'AI off',
        );

        // Filter to outliers only -> EMP_1 stays, EMP_2 hidden
        const outliersChip = container.querySelector('[data-testid="hr-guided-filter-outliers"]');
        await act(async () => {
          outliersChip?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector(`[data-testid="hr-guided-variance-row-${EMP_1}"]`)).toBeTruthy();
        expect(container.querySelector(`[data-testid="hr-guided-variance-row-${EMP_2}"]`)).toBeNull();

        // Open inline Quick Adjust on EMP_1 and save updated bonus
        const adjustBtn = container.querySelector(`[data-testid="hr-guided-quick-adjust-btn-${EMP_1}"]`);
        await act(async () => {
          adjustBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const bonusInput = container.querySelector('[data-testid="hr-guided-qa-bonus"]');
        expect(bonusInput).toBeTruthy();
        await act(async () => {
          typeFakeInput(bonusInput!, '8000000');
        });
        const form = container
          .querySelector('[data-testid="hr-guided-quick-adjust-form"]')
          ?.querySelector('form');
        expect(form).toBeTruthy();
        await act(async () => {
          form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
          for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        });

        expect(apiMocks.linesSetInputs).toHaveBeenCalledTimes(1);
        expect(apiMocks.linesSetInputs.mock.calls[0]?.[0]?.lineId).toBe(LINE_1);
        expect(apiMocks.linesSetInputs.mock.calls[0]?.[0]?.inputs?.bonus).toBe('8000000');
        expect(apiMocks.linesSetInputs.mock.calls[0]?.[0]?.inputs?.allowances).toHaveLength(1);
        expect(onDataChanged).toHaveBeenCalled();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('strips trailing .00 on zero-decimal currencies (VND) when initializing inline quick-adjust', async () => {
      const sheet = makeSheetOverride();
      (sheet.lines[0]!.inputs as Record<string, unknown>).bonus = '7000000.00';
      (sheet.lines[0]!.inputs as Record<string, unknown>).advance = '1000000.00';

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard
                    orgSlug="demo-org"
                    initialStep={2}
                    stateOverride={makeVnState()}
                    aiStatusOverride={{ aiStopped: true, aiBudgetSpent: false }}
                    sheetOverride={sheet}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const adjustBtn = container.querySelector(`[data-testid="hr-guided-quick-adjust-btn-${EMP_1}"]`);
        await act(async () => {
          adjustBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const bonusInput = container.querySelector('[data-testid="hr-guided-qa-bonus"]');
        const advanceInput = container.querySelector('[data-testid="hr-guided-qa-advance"]');
        expect(bonusInput?.value).toBe('7000000');
        expect(advanceInput?.value).toBe('1000000');

        // Leaving quick-adjust open, going back to Step 1, and running Sync All must close the stale form
        apiMocks.guidedSyncAll.mockResolvedValueOnce({
          runId: RUN_VN,
          legalEntityId: LE_ID,
          month: '2026-12',
          openedRun: false,
          fingerprint: FINGERPRINT,
          totalUpdatedLines: 1,
          totalSkippedManualOverrides: 0,
          sources: [{ source: 'leave', status: 'synced', updatedLines: 1, skippedManualOverrides: 0 }],
        });
        const step1Tab = container.querySelector('[data-testid="hr-guided-step-tab-1"]');
        await act(async () => {
          step1Tab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const syncBtn = container.querySelector('[data-testid="hr-guided-sync-all-btn"]');
        await act(async () => {
          syncBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const step2Tab = container.querySelector('[data-testid="hr-guided-step-tab-2"]');
        await act(async () => {
          step2Tab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-quick-adjust-form"]')).toBeNull();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });
  });

  describe('4. Step 3 (Approve, Publish & Pay): MFA step-up -> publish chain -> idempotent retry + VN/Global handoff', () => {
    it('enforces flag ack, handles MFA step-up, chains publishPayslips, and supports idempotent retry on publish failure', async () => {
      // First approve attempt returns STEP_UP_REQUIRED; second succeeds; first publish fails; retry publish succeeds
      apiMocks.runsApprove
        .mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED', message: 'Fresh MFA required' })
        .mockResolvedValueOnce({ runId: RUN_VN });
      apiMocks.guidedPublishPayslips
        .mockRejectedValueOnce(new Error('Email queue temporarily unavailable'))
        .mockResolvedValueOnce({
          runId: RUN_VN,
          month: '2026-12',
          receiptsPublished: 2,
          receiptsAlreadyPublished: 0,
          emailsQueued: 1,
          emailsAlreadySent: 0,
          emailsSkippedNoEmail: 1,
          emailsSkippedInFlight: 0,
          emailsSkippedFailed: 0,
          emailsSuppressed: 0,
          chatQueued: 0,
          chatAlreadyNotified: 0,
          chatOptedIn: 1,
        });

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={3} stateOverride={makeVnState()} />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        // Flag acknowledgement checkbox must be checked before approve button enables
        const approveBtn = container.querySelector('[data-testid="hr-guided-approve-btn"]');
        expect(approveBtn?.getAttribute('disabled')).not.toBeNull();

        const flagCheckbox = container.querySelector('[data-testid="hr-guided-accept-flags"]');
        await act(async () => {
          flagCheckbox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(approveBtn?.getAttribute('disabled')).toBeNull();

        // Enable email channel too
        const emailCheckbox = container.querySelector('[data-testid="hr-guided-channel-email"]');
        await act(async () => {
          emailCheckbox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        // Click Approve & Publish -> hits STEP_UP_REQUIRED -> shows StepUpPrompt
        await act(async () => {
          approveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-step-up"]')).toBeTruthy();

        // Verify MFA -> retries approve (succeeds) -> chains publishPayslips (fails first time)
        const verifyBtn = container.querySelector('[data-testid="mock-step-up-verify"]');
        await act(async () => {
          verifyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        expect(apiMocks.runsApprove).toHaveBeenCalledTimes(2);
        expect(apiMocks.runsApprove).toHaveBeenLastCalledWith({
          runId: RUN_VN,
          fingerprint: FINGERPRINT,
          acceptFlags: true,
        });
        expect(apiMocks.guidedPublishPayslips).toHaveBeenCalledTimes(1);
        expect(apiMocks.guidedPublishPayslips).toHaveBeenCalledWith({
          runId: RUN_VN,
          publishReceipts: true,
          sendEmails: true,
          notifyChat: false,
        });

        // Partial-failure retry banner appears; clicking Retry calls ONLY publishPayslips (never re-approves!)
        const retryBtn = container.querySelector('[data-testid="hr-guided-retry-publish-btn"]');
        expect(retryBtn).toBeTruthy();
        await act(async () => {
          retryBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        expect(apiMocks.runsApprove).toHaveBeenCalledTimes(2);
        expect(apiMocks.guidedPublishPayslips).toHaveBeenCalledTimes(2);
        expect(container.querySelector('[data-testid="hr-guided-publish-retry-alert"]')).toBeNull();
        expect(container.querySelector('[data-testid="hr-guided-publish-result"]')?.textContent).toContain(
          'Receipts published: 2',
        );
        // Non-zero skipped/failed/suppressed email count is surfaced clearly alongside the summary
        expect(container.querySelector('[data-testid="hr-guided-publish-skipped-emails"]')?.textContent).toContain(
          '1 missing email',
        );
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('resets acceptFlags checkbox and surfaces conflict alert when approve fails with 409', async () => {
      apiMocks.runsApprove.mockRejectedValueOnce({
        status: 409,
        code: 'HR_RUN_CHANGED',
        message: 'Fingerprint mismatch',
      });

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={3} stateOverride={makeVnState()} />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const flagCheckbox = container.querySelector('[data-testid="hr-guided-accept-flags"]');
        const approveBtn = container.querySelector('[data-testid="hr-guided-approve-btn"]');
        await act(async () => {
          flagCheckbox?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(approveBtn?.getAttribute('disabled')).toBeNull();

        await act(async () => {
          approveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        expect(container.querySelector('[data-testid="hr-guided-approve-conflict-alert"]')).toBeTruthy();
        // Checkbox must be reset so user explicitly re-acknowledges after refreshed fingerprint
        expect(approveBtn?.getAttribute('disabled')).not.toBeNull();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('disables period and entity selectors while approve is in flight so scope cannot drift mid-mutation', async () => {
      let resolveApprove: ((val: { runId: string }) => void) | null = null;
      apiMocks.runsApprove.mockImplementationOnce(
        () =>
          new Promise<{ runId: string }>((res) => {
            resolveApprove = res;
          }),
      );
      apiMocks.guidedPublishPayslips.mockRejectedValueOnce(new Error('Publish failed')).mockResolvedValueOnce({
        runId: RUN_VN,
        month: '2026-12',
        receiptsPublished: 2,
        receiptsAlreadyPublished: 0,
        emailsQueued: 0,
        emailsAlreadySent: 0,
        emailsSkippedNoEmail: 0,
        emailsSkippedInFlight: 0,
        emailsSkippedFailed: 0,
        emailsSuppressed: 0,
        chatQueued: 0,
        chatAlreadyNotified: 0,
        chatOptedIn: 0,
      });

      const LE_B = '00000000-0000-7000-8000-000000004202';
      const onScopeChange = vi.fn();
      const draftNoFlags = makeVnState({
        finalize: { ...makeVnState().finalize, requiresFlagAck: false, flaggedCount: 0 },
      });

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard
                    orgSlug="demo-org"
                    legalEntities={[
                      { id: LE_ID, name: 'Cong ty TNHH Minh Phat' },
                      { id: LE_B, name: 'Branch B LLC' },
                    ]}
                    initialStep={3}
                    stateOverride={draftNoFlags}
                    onSwitchToAdvanced={vi.fn()}
                    onScopeChange={onScopeChange}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const approveBtn = container.querySelector('[data-testid="hr-guided-approve-btn"]');
        await act(async () => {
          approveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
          for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        });

        // While approve is pending, both month and legal entity selectors AND switch-to-advanced MUST be disabled
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.disabled).toBe(true);
        expect(container.querySelector('[data-testid="hr-guided-entity-select"]')?.disabled).toBe(true);
        expect(
          container.querySelector('[data-testid="hr-guided-open-advanced-btn"]')?.getAttribute('disabled'),
        ).not.toBeNull();

        // Attempting to change month while pending must be ignored
        await act(async () => {
          typeFakeInput(container.querySelector('[data-testid="hr-guided-month-input"]')!, '2026-11');
        });
        expect(onScopeChange).not.toHaveBeenCalled();

        // Finish approve -> chained publish fails -> retry targets RUN_VN specifically
        await act(async () => {
          resolveApprove?.({ runId: RUN_VN });
          for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
        });
        const retryBtn = container.querySelector('[data-testid="hr-guided-retry-publish-btn"]');
        expect(retryBtn).toBeTruthy();

        await act(async () => {
          retryBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(apiMocks.guidedPublishPayslips).toHaveBeenLastCalledWith({
          runId: RUN_VN,
          publishReceipts: true,
          sendEmails: false,
          notifyChat: false,
        });
        // After mutation finishes, selectors re-enable
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.disabled).toBe(false);
        expect(container.querySelector('[data-testid="hr-guided-entity-select"]')?.disabled).toBe(false);
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('renders VN vs Global Payout Handoff bars with strict pack isolation', () => {
      const vnApproved = makeVnState({
        inputs: { ...makeVnState().inputs, run: { ...makeVnState().inputs.run, status: 'approved' } },
      });
      const vnHtml = renderUi(
        <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={3} stateOverride={vnApproved} />,
        { locale: 'vi', currency: 'VND' },
      );
      expect(vnHtml).toContain('data-testid="hr-guided-handoff-vietqr"');
      expect(vnHtml).toContain('data-testid="hr-guided-handoff-bank-export"');
      expect(vnHtml).toContain('data-testid="hr-guided-handoff-settlement"');
      expect(vnHtml).not.toContain('data-testid="hr-guided-handoff-global-csv"');

      const vnPaid = makeVnState({
        inputs: { ...makeVnState().inputs, run: { ...makeVnState().inputs.run, status: 'paid' } },
      });
      const vnPaidHtml = renderUi(
        <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={3} stateOverride={vnPaid} />,
        { locale: 'vi', currency: 'VND' },
      );
      expect(vnPaidHtml).toMatch(/disabled[^>]*data-testid="hr-guided-handoff-vietqr"/);
      expect(vnPaidHtml).toMatch(/disabled[^>]*data-testid="hr-guided-handoff-bank-export"/);

      const globalApproved = makeGlobalState({
        inputs: { ...makeGlobalState().inputs, run: { ...makeGlobalState().inputs.run, status: 'approved' } },
      });
      const globalHtml = renderUi(
        <HrGuidedPayrollWizard
          orgSlug="acme-us"
          initialStep={3}
          isGlobalOrg={true}
          orgCurrency="USD"
          stateOverride={globalApproved}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(globalHtml).toContain('data-testid="hr-guided-handoff-global-csv"');
      expect(globalHtml).toContain('data-testid="hr-guided-handoff-global-pdf"');
      expect(globalHtml).toContain('data-testid="hr-guided-handoff-global-gl"');
      expect(globalHtml).not.toContain('data-testid="hr-guided-handoff-vietqr"');
      expect(globalHtml).not.toContain('VietQR');
      expect(globalHtml).not.toContain('BHXH');
      expect(globalHtml).not.toContain('VND');
      expect(globalHtml).not.toContain('₫');
    });
  });

  describe('5. /hr/payroll Mode Switcher & URL Deep-Link Integration + Keyboard Accessibility', () => {
    it('supports keyboard ArrowRight/ArrowLeft/Home/End navigation across stepper tabs with live announcement', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard orgSlug="demo-org" initialStep={1} stateOverride={makeVnState()} />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const tab1 = container.querySelector('[data-testid="hr-guided-step-tab-1"]');
        expect(tab1?.getAttribute('aria-current')).toBe('step');

        await act(async () => {
          tab1?.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-step2-panel"]')).toBeTruthy();
        expect(container.querySelector('[data-testid="hr-guided-live-region"]')?.textContent).toContain(
          'Step 2',
        );

        const tab2 = container.querySelector('[data-testid="hr-guided-step-tab-2"]');
        await act(async () => {
          tab2?.dispatchEvent({ type: 'keydown', key: 'End', bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-step3-panel"]')).toBeTruthy();

        const tab3 = container.querySelector('[data-testid="hr-guided-step-tab-3"]');
        await act(async () => {
          tab3?.dispatchEvent({ type: 'keydown', key: 'Home', bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-step1-panel"]')).toBeTruthy();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('renders mode switcher on /hr/payroll and respects ?mode=guided&step=2&runId=... deep-link', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const win = globalThis.window as unknown as {
        location: { search: string; href: string; pathname: string; hash: string };
      };
      win.location = {
        search: `?mode=guided&step=2&runId=${RUN_VN}`,
        href: `https://app.ludy.vn/demo-org/hr/payroll?mode=guided&step=2&runId=${RUN_VN}`,
        pathname: '/demo-org/hr/payroll',
        hash: '',
      };

      cache.current.setQueryData(['me', 'get', {}], {
        orgs: [{ slug: 'demo-org', role: 'owner' }],
      });
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'demo-org',
        baseCurrency: 'VND',
        localizationPack: 'vn',
      });
      cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]);
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [
        {
          id: RUN_VN,
          month: '2026-12',
          status: 'draft',
          legalEntityId: LE_ID,
          lines: 2,
          currency: 'VND',
          localizationPack: 'vn',
          totals: { net: '46200000' },
        },
      ]);
      cache.current.setQueryData(['hr', 'payroll', 'guided', 'state', { runId: RUN_VN }], makeVnState());
      cache.current.setQueryData(['hr', 'payroll', 'guided', 'aiStatus', {}], {
        aiStopped: false,
        aiBudgetSpent: false,
      });

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('vi');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrPayrollContent orgSlug="demo-org" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        expect(container.querySelector('[data-testid="hr-payroll-mode-switcher"]')).toBeTruthy();
        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeTruthy();
        expect(container.querySelector('[data-testid="hr-guided-step2-panel"]')).toBeTruthy();
        // Explicit ?mode=guided hides the legacy multi-panel stack
        expect(container.querySelector('[data-testid="hr-payroll-runs-card"]')).toBeNull();

        // Clicking Full / Advanced View reveals the legacy runs table
        const advancedBtn = container.querySelector('[data-testid="hr-payroll-mode-advanced"]');
        await act(async () => {
          advancedBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeNull();
        expect(container.querySelector('[data-testid="hr-payroll-runs-card"]')).toBeTruthy();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('keeps Guided wizard mounted through default-mode approve -> publish failure -> retry when runs list flips to approved', async () => {
      const currentMonth = vietnamToday().slice(0, 7);
      apiMocks.runsApprove.mockImplementationOnce(async () => {
        cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [
          {
            id: RUN_VN,
            month: currentMonth,
            status: 'approved',
            legalEntityId: LE_ID,
            lines: 2,
            currency: 'VND',
            localizationPack: 'vn',
            totals: { net: '46200000' },
          },
        ]);
        return { runId: RUN_VN };
      });
      apiMocks.guidedPublishPayslips
        .mockRejectedValueOnce(new Error('Temporary publish error'))
        .mockResolvedValueOnce({
          runId: RUN_VN,
          month: currentMonth,
          receiptsPublished: 2,
          receiptsAlreadyPublished: 0,
          emailsQueued: 0,
          emailsAlreadySent: 0,
          emailsSkippedNoEmail: 0,
          emailsSkippedInFlight: 0,
          emailsSkippedFailed: 0,
          emailsSuppressed: 0,
          chatQueued: 0,
          chatAlreadyNotified: 0,
          chatOptedIn: 0,
        });

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const win = globalThis.window as unknown as {
        location: { search: string; href: string; pathname: string; hash: string };
      };
      // Default landing with NO ?mode= URL param
      win.location = {
        search: '',
        href: 'https://app.ludy.vn/demo-org/hr/payroll',
        pathname: '/demo-org/hr/payroll',
        hash: '',
      };

      const baseState = makeVnState({
        month: currentMonth,
        recommendedStep: 3,
        inputs: {
          ...makeVnState().inputs,
          run: { ...makeVnState().inputs.run, month: currentMonth, status: 'draft' },
        },
        finalize: {
          ...makeVnState().finalize,
          requiresFlagAck: false,
          flaggedCount: 0,
        },
      });

      cache.current.setQueryData(['me', 'get', {}], {
        orgs: [{ slug: 'demo-org', role: 'owner' }],
      });
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'demo-org',
        baseCurrency: 'VND',
        localizationPack: 'vn',
      });
      cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]);
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [
        {
          id: RUN_VN,
          month: currentMonth,
          status: 'draft',
          legalEntityId: LE_ID,
          lines: 2,
          currency: 'VND',
          localizationPack: 'vn',
          totals: { net: '46200000' },
        },
      ]);
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: currentMonth, legalEntityId: LE_ID }],
        baseState,
      );

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrPayrollContent orgSlug="demo-org" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeTruthy();
        const approveBtn = container.querySelector('[data-testid="hr-guided-approve-btn"]');
        expect(approveBtn).toBeTruthy();

        await act(async () => {
          approveBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        // Wizard MUST remain mounted and show the inline retry banner (never unmounted!)
        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeTruthy();
        const retryBtn = container.querySelector('[data-testid="hr-guided-retry-publish-btn"]');
        expect(retryBtn).toBeTruthy();

        await act(async () => {
          retryBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(apiMocks.guidedPublishPayslips).toHaveBeenCalledTimes(2);
        expect(container.querySelector('[data-testid="hr-guided-publish-result"]')).toBeTruthy();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('preserves deep-linked ?runId= entity/month scope cleanly when switching month or legal entity', async () => {
      const LE_B = '00000000-0000-7000-8000-000000004202';
      const deepState = makeVnState({
        legalEntityId: LE_B,
        employerName: 'Branch B LLC',
        month: '2026-10',
        recommendedStep: 1,
        inputs: {
          ...makeVnState().inputs,
          run: { ...makeVnState().inputs.run, month: '2026-10' },
        },
      });
      const onScopeChange = vi.fn();

      cache.current.setQueryData(['hr', 'payroll', 'guided', 'state', { runId: RUN_VN }], deepState);
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: '2026-11', legalEntityId: LE_B }],
        makeVnState({ legalEntityId: LE_B, employerName: 'Branch B LLC', month: '2026-11', recommendedStep: 1 }),
      );
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: '2026-11', legalEntityId: LE_ID }],
        makeVnState({ legalEntityId: LE_ID, employerName: 'Cong ty TNHH Minh Phat', month: '2026-11', recommendedStep: 1 }),
      );

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard
                    orgSlug="demo-org"
                    legalEntities={[
                      { id: LE_ID, name: 'Cong ty TNHH Minh Phat' },
                      { id: LE_B, name: 'Branch B LLC' },
                    ]}
                    initialRunId={RUN_VN}
                    onScopeChange={onScopeChange}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const monthInput = container.querySelector('[data-testid="hr-guided-month-input"]');
        const entitySelect = container.querySelector('[data-testid="hr-guided-entity-select"]');
        expect(monthInput?.value).toBe('2026-10');
        expect(entitySelect?.value).toBe(LE_B);

        // Typing a partial/implausible year ('0002-12') on a loaded run must keep draft text without snapping back or firing scope change
        await act(async () => {
          typeFakeInput(monthInput!, '0002-12');
        });
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('0002-12');
        expect(onScopeChange).not.toHaveBeenCalled();

        // Committing a complete plausible month keeps entity B (not entity A!) and notifies onScopeChange(null)
        await act(async () => {
          typeFakeInput(container.querySelector('[data-testid="hr-guided-month-input"]')!, '2026-11');
        });
        expect(onScopeChange).toHaveBeenCalledWith(null);
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('2026-11');
        expect(container.querySelector('[data-testid="hr-guided-entity-select"]')?.value).toBe(LE_B);

        // Changing entity keeps month 2026-11
        await act(async () => {
          const selectNode = container.querySelector('[data-testid="hr-guided-entity-select"]')!;
          fakeInputValueSetter.call(selectNode, LE_ID);
          selectNode.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('2026-11');
        expect(container.querySelector('[data-testid="hr-guided-entity-select"]')?.value).toBe(LE_ID);
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('keeps period bar mounted while typing implausible month and allows recovering from an invalid ?runId= error', async () => {
      const BAD_RUN_ID = '00000000-0000-7000-8000-000000009999';
      const onScopeChange = vi.fn();
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: '2026-11', legalEntityId: LE_ID }],
        makeVnState({ month: '2026-11', recommendedStep: 1 }),
      );

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrGuidedPayrollWizard
                    orgSlug="demo-org"
                    legalEntities={[{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]}
                    initialRunId={BAD_RUN_ID}
                    onScopeChange={onScopeChange}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        // Wait for the uncached bad runId query to fail into error state
        await act(async () => {
          await Promise.resolve();
        });

        // Error box renders below the still-mounted period bar
        expect(container.querySelector('[data-testid="hr-guided-payroll-error"]')).toBeTruthy();
        const monthInput = container.querySelector('[data-testid="hr-guided-month-input"]');
        expect(monthInput).toBeTruthy();

        // Typing an incomplete/implausible year ('0002-12') does NOT trigger a scope change or unmount the bar
        await act(async () => {
          typeFakeInput(monthInput!, '0002-12');
        });
        expect(onScopeChange).not.toHaveBeenCalled();
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('0002-12');

        // Typing a complete plausible YYYY-MM ('2026-11') clears the bad runId and recovers cleanly
        await act(async () => {
          typeFakeInput(container.querySelector('[data-testid="hr-guided-month-input"]')!, '2026-11');
        });
        expect(onScopeChange).toHaveBeenCalledWith(null);
        expect(container.querySelector('[data-testid="hr-guided-payroll-error"]')).toBeNull();
        expect(container.querySelector('[data-testid="hr-guided-step1-panel"]')).toBeTruthy();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('waits for runs.list before mounting Guided wizard in default mode and clears URL step/runId on scope change', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const replaceStateSpy = vi.fn();
      const win = globalThis.window as unknown as {
        location: { search: string; href: string; pathname: string; hash: string };
        history: { state: unknown; replaceState: (...args: unknown[]) => void };
      };
      win.history = { state: null, replaceState: replaceStateSpy };
      win.location = {
        search: '',
        href: 'https://app.ludy.vn/demo-org/hr/payroll',
        pathname: '/demo-org/hr/payroll',
        hash: '',
      };

      cache.current.setQueryData(['me', 'get', {}], {
        orgs: [{ slug: 'demo-org', role: 'owner' }],
      });
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'demo-org',
        baseCurrency: 'VND',
        localizationPack: 'vn',
      });
      cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]);
      // Keep runs.list genuinely pending on first render (no explicit ?mode=)
      apiMocks.pendingQueries.add('hr.payroll.runs.list');

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        // First render while runs.list is pending (no explicit ?mode=): wizard must NOT flash
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrPayrollContent orgSlug="demo-org" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeNull();
      } finally {
        apiMocks.pendingQueries.delete('hr.payroll.runs.list');
        await domHarness.teardownScopedDom();
      }

      // Second mount: explicit ?mode=guided&step=3&runId=... -> changing month clears step & runId in URL
      const domHarness2 = createScopedDomHarness();
      const body2 = domHarness2.installScopedDom();
      const win2 = globalThis.window as unknown as {
        location: { search: string; href: string; pathname: string; hash: string };
        history: { state: unknown; replaceState: (...args: unknown[]) => void };
      };
      const replaceStateSpy2 = vi.fn();
      win2.history = { state: null, replaceState: replaceStateSpy2 };
      win2.location = {
        search: `?mode=guided&step=3&runId=${RUN_VN}`,
        href: `https://app.ludy.vn/demo-org/hr/payroll?mode=guided&step=3&runId=${RUN_VN}`,
        pathname: '/demo-org/hr/payroll',
        hash: '',
      };
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [
        {
          id: RUN_VN,
          month: '2026-12',
          status: 'draft',
          legalEntityId: LE_ID,
          lines: 2,
          currency: 'VND',
          localizationPack: 'vn',
          totals: { net: '46200000' },
        },
      ]);
      cache.current.setQueryData(['hr', 'payroll', 'guided', 'state', { runId: RUN_VN }], makeVnState());
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: '2026-11', legalEntityId: LE_ID }],
        makeVnState({ month: '2026-11', recommendedStep: 1 }),
      );

      const container2 = new FakeDomNode(1, 'div');
      body2.appendChild(container2);
      const root2 = createRoot(container2 as unknown as Element);
      domHarness2.setMountedRoot(root2);

      try {
        setActiveLocale('en');
        await act(async () => {
          root2.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrPayrollContent orgSlug="demo-org" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        expect(container2.querySelector('[data-testid="hr-guided-step3-panel"]')).toBeTruthy();
        const monthInput = container2.querySelector('[data-testid="hr-guided-month-input"]');
        await act(async () => {
          typeFakeInput(monthInput!, '2026-11');
        });
        expect(replaceStateSpy2).toHaveBeenLastCalledWith(
          null,
          '',
          '/demo-org/hr/payroll?mode=guided',
        );
        expect(container2.querySelector('[data-testid="hr-guided-step1-panel"]')).toBeTruthy();
      } finally {
        await domHarness2.teardownScopedDom();
      }
    });

    it('opens the most recent prior-month draft in default mode and surfaces inline refetch errors while disabling approve', async () => {
      const PRIOR_RUN = '00000000-0000-7000-8000-000000004299';
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const win = globalThis.window as unknown as {
        location: { search: string; href: string; pathname: string; hash: string };
      };
      win.location = {
        search: '',
        href: 'https://app.ludy.vn/demo-org/hr/payroll',
        pathname: '/demo-org/hr/payroll',
        hash: '',
      };

      const priorState = makeVnState({
        month: '2025-11',
        recommendedStep: 3,
        inputs: {
          ...makeVnState().inputs,
          run: { ...makeVnState().inputs.run, runId: PRIOR_RUN, month: '2025-11', status: 'draft' },
        },
        finalize: {
          ...makeVnState().finalize,
          requiresFlagAck: false,
          flaggedCount: 0,
        },
      });

      cache.current.setQueryData(['me', 'get', {}], {
        orgs: [{ slug: 'demo-org', role: 'owner' }],
      });
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'demo-org',
        baseCurrency: 'VND',
        localizationPack: 'vn',
      });
      cache.current.setQueryData(['legalEntities', 'list', {}], [{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]);
      // Only a prior-month draft exists (no draft for current month)
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [
        {
          id: PRIOR_RUN,
          month: '2025-11',
          status: 'draft',
          legalEntityId: LE_ID,
          lines: 2,
          currency: 'VND',
          localizationPack: 'vn',
          totals: { net: '46200000' },
        },
      ]);
      cache.current.setQueryData(['hr', 'payroll', 'guided', 'state', { runId: PRIOR_RUN }], priorState);

      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="VND">
                  <HrPayrollContent orgSlug="demo-org" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        // Default mode opens the prior-month draft directly instead of an empty current month
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('2025-11');
        expect(container.querySelector('[data-testid="hr-guided-step3-panel"]')).toBeTruthy();
        expect(container.querySelector('[data-testid="hr-guided-approve-btn"]')?.getAttribute('disabled')).toBeNull();

        // Toggling to Advanced and back to Guided preserves the prior-month draft runId
        const advancedBtn = container.querySelector('[data-testid="hr-payroll-mode-advanced"]');
        await act(async () => {
          advancedBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-payroll-wizard"]')).toBeNull();
        const guidedBtn = container.querySelector('[data-testid="hr-payroll-mode-guided"]');
        await act(async () => {
          guidedBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(container.querySelector('[data-testid="hr-guided-month-input"]')?.value).toBe('2025-11');

        // Trigger a failed refetch while stale data remains cached -> inline refresh error appears & Approve disables
        await act(async () => {
          await cache.current.invalidateQueries({
            queryKey: ['hr', 'payroll', 'guided', 'state', { runId: PRIOR_RUN }],
          });
        });
        expect(container.querySelector('[data-testid="hr-guided-refresh-error"]')).toBeTruthy();
        expect(
          container.querySelector('[data-testid="hr-guided-approve-btn"]')?.getAttribute('disabled'),
        ).not.toBeNull();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('passes the selected legalEntityId and currency to onOpenDeductionRules in a 2-entity Global org', async () => {
      const LE_B = '00000000-0000-7000-8000-000000004202';
      const currentMonth = vietnamToday().slice(0, 7);
      const onOpenDeductionRules = vi.fn();
      const entityAState = makeGlobalState({
        legalEntityId: LE_ID,
        employerName: 'Acme US Inc.',
        month: currentMonth,
        recommendedStep: 1,
      });
      const entityBState = makeGlobalState({
        legalEntityId: LE_B,
        employerName: 'Acme UK Ltd.',
        month: currentMonth,
        recommendedStep: 1,
        inputs: {
          ...makeGlobalState().inputs,
          run: { ...makeGlobalState().inputs.run, month: currentMonth, currency: 'GBP' },
        },
      });
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: currentMonth, legalEntityId: LE_ID }],
        entityAState,
      );
      cache.current.setQueryData(
        ['hr', 'payroll', 'guided', 'state', { month: currentMonth, legalEntityId: LE_B }],
        entityBState,
      );

      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="USD">
                  <HrGuidedPayrollWizard
                    orgSlug="acme-global"
                    legalEntities={[
                      { id: LE_ID, name: 'Acme US Inc.' },
                      { id: LE_B, name: 'Acme UK Ltd.' },
                    ]}
                    isGlobalOrg={true}
                    orgCurrency="USD"
                    isOwnerOrAdmin={true}
                    initialStep={1}
                    onOpenDeductionRules={onOpenDeductionRules}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        // Switch from Entity A to Entity B -> Manage deduction rules must receive Entity B + GBP
        const entitySelect = container.querySelector('[data-testid="hr-guided-entity-select"]')!;
        await act(async () => {
          fakeInputValueSetter.call(entitySelect, LE_B);
          entitySelect.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
        });
        const rulesBtn = container.querySelector('[data-testid="hr-guided-manage-deduction-rules-btn"]');
        expect(rulesBtn).toBeTruthy();
        await act(async () => {
          rulesBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(onOpenDeductionRules).toHaveBeenCalledWith({
          legalEntityId: LE_B,
          currency: 'GBP',
        });
      } finally {
        await domHarness.teardownScopedDom();
      }
    });
  });

  describe('6. #1210 Vy-only compliance, vi/en i18n parity, touch targets, & zero em dashes', () => {
    it('enforces exact vi/en key & placeholder parity and zero Unicode em dashes in hrPayroll.guided', () => {
      const viLeaves = collectLeafStrings(viMessages.hrPayroll.guided);
      const enLeaves = collectLeafStrings(enMessages.hrPayroll.guided);
      expect(Object.keys(viLeaves).sort()).toEqual(Object.keys(enLeaves).sort());

      for (const [key, viText] of Object.entries(viLeaves)) {
        const enText = enLeaves[key]!;
        expect(extractPlaceholders(viText), `Placeholder mismatch on ${key}`).toEqual(
          extractPlaceholders(enText),
        );
        expect(viText, `Em dash forbidden in vi.${key}`).not.toContain('\u2014');
        expect(enText, `Em dash forbidden in en.${key}`).not.toContain('\u2014');
      }
    });

    it('contains ZERO #1210 violations ("Hỏi Ly", "Ask Ly", "trợ lý", "assistant", "chatbot") in wizard source and i18n', () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const wizardSrc = readFileSync(
        resolve(here, '../src/components/hr/HrGuidedPayrollWizard.tsx'),
        'utf8',
      );
      expect(wizardSrc).toContain('PHONE_TARGET');
      expect(wizardSrc).not.toContain('\u2014');

      const forbidden = [
        /hỏi\s+ly/i,
        /ask\s+ly/i,
        /hỏi\s+\{finance\}/i,
        /ask\s+\{finance\}/i,
        /trợ\s+lý/i,
        /\bassistant\b/i,
        /\bchatbot\b/i,
      ];

      const allGuidedCopy = [
        ...Object.values(collectLeafStrings(viMessages.hrPayroll.guided)),
        ...Object.values(collectLeafStrings(enMessages.hrPayroll.guided)),
      ];
      for (const text of allGuidedCopy) {
        for (const pattern of forbidden) {
          expect(text, `Forbidden #1210 phrase matched: ${pattern}`).not.toMatch(pattern);
        }
      }
      // Strip top-level license/spec comment lines before scanning wizard code strings
      const codeBody = wizardSrc.replace(/^\/\/.*$/gm, '');
      for (const pattern of forbidden) {
        expect(codeBody, `Forbidden #1210 phrase in wizard code: ${pattern}`).not.toMatch(pattern);
      }
    });
  });

  describe('7. #12651 due scheduled pay changes payroll gate UI & deep-links', () => {
    it('builds org-scoped and fallback deep-links to /hr/employees?tab=directory&filter=scheduled_changes', () => {
      expect(buildScheduledPayChangesHref('demo-org')).toBe(
        '/demo-org/hr/employees?tab=directory&filter=scheduled_changes',
      );
      expect(buildScheduledPayChangesHref(undefined)).toBe(
        '/hr/employees?tab=directory&filter=scheduled_changes',
      );
    });

    it('renders blocking scheduled pay changes banner and deep-links across Steps 1, 2, and 3', () => {
      const dueState = makeVnState({
        recommendedStep: 1,
        inputs: {
          ...makeVnState().inputs,
          run: {
            ...makeVnState().inputs.run,
            approvable: false,
            obstacles: ['scheduled_pay_changes_due'],
          },
          sources: {
            ...makeVnState().inputs.sources,
            scheduledPayChangesDue: 2,
          },
        },
        variance: {
          ...makeVnState().variance,
          checks: makeVnState().variance.checks.map((c) =>
            c.code === 'guided_unsynced_inputs'
              ? {
                  ...c,
                  severity: 'block' as const,
                  count: 5,
                  summaryVi: 'Con 5 muc dau vao can xu ly (thay doi luong den han chua ap dung: 2).',
                  summaryEn: '5 input items require action (due scheduled pay changes not yet applied: 2).',
                }
              : c,
          ),
        },
        finalize: {
          ...makeVnState().finalize,
          canApprove: false,
        },
      });
      const currentMonth = vietnamToday().slice(0, 7);
      const seededState = {
        ...dueState,
        month: currentMonth,
        inputs: {
          ...dueState.inputs,
          run: { ...dueState.inputs.run, month: currentMonth },
        },
      };

      const renderStep = (step: 1 | 2 | 3) => {
        cache.current.clear();
        cache.current.setQueryData(
          ['hr', 'payroll', 'guided', 'state', { month: currentMonth, legalEntityId: LE_ID }],
          seededState,
        );
        setActiveLocale('vi');
        return renderToStaticMarkup(
          <QueryClientProvider client={cache.current}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <HrGuidedPayrollWizard
                  orgSlug="demo-org"
                  legalEntities={[{ id: LE_ID, name: 'Cong ty TNHH Minh Phat' }]}
                  isGlobalOrg={false}
                  orgCurrency="VND"
                  isOwnerOrAdmin={true}
                  initialStep={step}
                />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      };

      const expectedHref = '/demo-org/hr/employees?tab=directory&amp;filter=scheduled_changes';

      const step1Html = renderStep(1);
      expect(step1Html).toContain('data-testid="hr-guided-scheduled-pay-changes-due"');
      expect(step1Html).toContain('data-testid="hr-guided-source-scheduled-pay-changes"');
      expect(step1Html).toContain('data-testid="hr-guided-scheduled-pay-changes-link"');
      expect(step1Html).toContain(expectedHref);

      const step2Html = renderStep(2);
      expect(step2Html).toContain('data-testid="hr-guided-check-scheduled-pay-changes-link"');
      expect(step2Html).toContain(expectedHref);

      const step3Html = renderStep(3);
      expect(step3Html).toContain('data-testid="hr-guided-obstacle-scheduled-pay-changes-link"');
      expect(step3Html).toContain(expectedHref);
    });
  });
});
