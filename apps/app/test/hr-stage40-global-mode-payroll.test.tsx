// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-3 (#11629, docs/plan/payroll.md section 42):
// Web unit & SSR/RTL tests for:
// 1. Org baseCurrency formatting helper (`hr-currency.ts`: USD 2dp, JPY 0dp, KWD 3dp, VND 0dp, zero float math)
// 2. Global org (USD & JPY) `/hr/payroll`, `/hr/my`, `/hr/declarations`, and `/hr/attendance` holidays
//    with zero leaked 'VND' labels and hidden VN statutory panels (VietQR, VN bank export, 13th month, BHXH, PIT, filing pack)
// 3. Vietnam (vn) org 100% UI & formatting parity
// 4. HrGlobalDeductionRulesDrawer CRUD payload builder, owner/admin gating, & zero-rule empty state
// 5. HrGlobalPayrollClosePanel English PDF, step-up MFA generic CSV export, GL posting, Ly 3 badges + brief (AI-on & AI-off, #1210 compliant)
// 6. SelfPayslipDetail English payslip PDF & baseCurrency display on /hr/my
// 7. VyTasksRail watch routing (`global-payroll-draft-open`, `global-payroll-missing-payout-details`)
// 8. EN/VI i18n key parity, zero em/en dashes, and zero "Ask Ly" / "Hỏi Ly" violations
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_INSURANCE_FUNDS,
  type HrActionFeedItem,
  type HrGlobalDeductionRuleListResult,
  type HrGlobalPayrollBriefResult,
  type HrPayslip,
  type HrRunSheet,
  type HrRunSummary,
  type PayrollSettlement,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  formatHrCanonicalForLocale,
  formatHrMoney,
  formatHrSignedMoney,
  hrCurrencyMinorUnits,
  hrGrossSalaryPresets,
  isValidHrCurrencyAmount,
  normalizeHrCurrencyInput,
  normalizeHrRateInput,
  normalizeHrSignedCurrencyInput,
  sanitizeHrSignedMoneyInput,
  useHrCurrencyDefault,
} from '../src/lib/hr-currency.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';
import {
  HR_WATCH_ID_PREFIX,
  hrWatchHref,
  hrWatchStatus,
  hrWatchesToTasks,
  safeHrHref,
  type HrWatchLabels,
} from '../src/lib/vy-hr-watches.ts';
import { VyTasksRail } from '../src/components/vy/vy-tasks-rail.tsx';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string; [k: string]: unknown }) =>
    createElement('a', { href: typeof to === 'string' ? to : '#', ...rest }, children),
  useParams: () => ({ slug: 'acme-us' }),
  useRouter: () => ({ navigate: vi.fn() }),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({
    closeLabel,
    children,
    ...rest
  }: {
    closeLabel?: string;
    children?: ReactNode;
    [k: string]: unknown;
  }) =>
    createElement(
      'section',
      { 'data-slot': 'sheet-content', 'aria-label': closeLabel, ...rest },
      children,
    ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('header', { 'data-slot': 'sheet-header', ...rest }, children),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('h2', { 'data-slot': 'sheet-title', ...rest }, children),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('p', { 'data-slot': 'sheet-description', ...rest }, children),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-slot': 'sheet-body', ...rest }, children),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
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
        globalDeduction: {
          rule: {
            list: vi.fn(),
            upsert: vi.fn(),
            archive: vi.fn(),
          },
        },
        payroll: {
          bankFileExportCsv: vi.fn(),
          globalBrief: vi.fn(),
          lines: {
            payslipPdf: vi.fn(),
          },
        },
        self: {
          payslips: {
            pdf: vi.fn(),
            explain: vi.fn(),
          },
        },
      },
      inbox: {
        request: vi.fn(),
      },
    },
    clientForOrg: () => ({}),
    apiFetch: vi.fn(),
    queryClient: cache.current,
    getCurrentOrg: () => 'acme-us',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrGlobalDeductionRulesDrawer,
  buildGlobalDeductionRulePayload,
  draftFromGlobalDeductionRule,
  emptyGlobalDeductionDraft,
} = await import('../src/components/hr-global-deduction-rules-drawer.tsx');
const { HrGlobalPayrollClosePanel } = await import(
  '../src/components/hr-global-payroll-close-panel.tsx'
);
const { HrHolidayCalendarPanel } = await import(
  '../src/components/hr-stage11a-holiday-ot-panels.tsx'
);
const { HrKpiCommissionsPanel, HrRecurringAllowancesPanel, computePerWorkedDayAllowancePreview } =
  await import('../src/components/hr-stage8c-panels.tsx');
const { HrStage6bApprovalQueues } = await import('../src/components/hr-stage6b-cards.tsx');
const { HrAttendancePayPanel } = await import('../src/components/hr-attendance-pay-panel.tsx');
const { HrSalesCommissionWorkbench } = await import(
  '../src/components/hr-sales-commission-workbench.tsx'
);
const { HrContractorPayoutsPanel } = await import(
  '../src/components/hr-contractor-payouts-panel.tsx'
);
const { HrSelfCoworkerCard } = await import('../src/components/hr-self-coworker-card.tsx');
const {
  buildAnnualOrgBudgetUpsertInput,
  buildSeedBaselineInput,
  keptMonthlyCapFromSeedResult,
} = await import('../src/components/hr-payroll-budget-planner-panel.tsx');
const { TermsFields, blankTerms, buildEmploymentPayload, termsValid } = await import(
  '../src/components/hr/hr-employee-peek-sheet.tsx'
);
const { buildRenewCommandInput, buildRenewalFormState, evaluateLocalRenewalState } = await import(
  '../src/components/hr-contract-renewal-drawer.tsx'
);
const {
  HrPayrollContent,
  Sheet,
  Payslip,
  InputsForm,
  resolvePayrollTabParam,
  stateOf,
  inputsOf,
  formOk,
  buildAdjustLinePayload,
} = await import('../src/routes/hr-payroll.tsx');
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const fakeInputValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function typeFakeInput(node: FakeDomNode, value: string): void {
  // React only routes `input` events of text-like inputs to onChange; FakeDomNode leaves an untyped input's type empty.
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeInputValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}
const { SelfPayslipDetail, buildDeterministicPayslipExplanation } = await import(
  '../src/routes/hr-my.tsx'
);
const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { I18nProvider, OrgCurrencyProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const LE_ID = '00000000-0000-7000-8000-000000004001';
const RUN_USD = '00000000-0000-7000-8000-000000004011';
const RUN_VN = '00000000-0000-7000-8000-000000004012';
const LINE_USD = '00000000-0000-7000-8000-000000004021';
const LINE_JPY = '00000000-0000-7000-8000-000000004022';
const EMP_1 = '00000000-0000-7000-8000-000000004031';
const RULE_1 = '00000000-0000-7000-8000-000000004041';
const PROPOSAL_1 = '00000000-0000-7000-8000-000000004051';

function renderUi(
  ui: ReactNode,
  options: { locale?: 'vi' | 'en'; currency?: string } = {},
): string {
  setActiveLocale(options.locale ?? 'en');
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <OrgCurrencyProvider currency={options.currency ?? 'USD'}>{ui}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function makeGlobalBrief(aiOk: boolean): HrGlobalPayrollBriefResult {
  return {
    runId: RUN_USD,
    month: '2026-12',
    currency: 'USD',
    localizationPack: 'global',
    checks: [
      {
        code: 'global_missing_payout_details',
        severity: 'warn',
        count: 1,
        llmCost: 0,
        aliases: ['E2'],
        summaryVi: '1 nhân sự có thực nhận chưa có thông tin tài khoản ngân hàng (E2).',
        summaryEn: '1 payable employee is missing bank payout details (E2).',
      },
      {
        code: 'global_net_variance_outlier',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Không có biến động thực nhận vượt ngưỡng +/-25%.',
        summaryEn: 'No net pay variance outliers beyond +/-25%.',
      },
      {
        code: 'global_vn_statutory_leak_guard',
        severity: 'info',
        count: 0,
        llmCost: 0,
        aliases: [],
        summaryVi: 'Không phát hiện khoản khấu trừ luật định Việt Nam.',
        summaryEn: 'Zero Vietnam statutory deductions detected on Global run lines.',
      },
    ],
    summary: aiOk
      ? 'Global payroll 2026-12 in USD has 1 employee missing bank payout details (E2).'
      : 'Deterministic summary: 2026-12 USD run has 1 payout detail warning (E2); variance and VN guard clear.',
    highlights: ['E2 requires bank payout details before CSV export.'],
    nextActions: ['Collect payout account details for E2 and approve run before CSV export.'],
    ai: aiOk ? { ok: true, reason: 'ok' } : { ok: false, reason: 'off' },
    tainted: true,
    humanApprovalRequired: true,
  };
}

function makeGlobalPayslip(currency: 'USD' | 'JPY'): HrPayslip {
  const isJpy = currency === 'JPY';
  return {
    lineId: isJpy ? LINE_JPY : LINE_USD,
    runId: RUN_USD,
    month: '2026-12',
    status: 'approved',
    currency,
    localizationPack: 'global',
    employerName: isJpy ? 'Tokyo Craft KK' : 'Acme Global Inc.',
    employeeName: isJpy ? 'Kenji Sato' : 'Alice Morgan',
    figures: {
      gross: isJpy ? '500000' : '5000.00',
      employeeInsurance: '0',
      taxableIncome: isJpy ? '500000' : '5000.00',
      pit: isJpy ? '50000' : '500.00',
      net: isJpy ? '450000' : '4500.00',
      employerInsurance: '0',
      unionFee: '0',
      employerCost: isJpy ? '500000' : '5000.00',
    },
    breakdown: {
      pay: {
        baseWage: isJpy ? '500000' : '5000.00',
        allowances: [],
        overtime: [],
        nightWork: null,
        bonus: '0',
        unpaidReduction: '0',
      },
      insurance: { funds: [], suspended: null },
      tax: { mode: 'global_voluntary' },
      deductions: { advance: '0', damage: '0', other: '0' },
    } as unknown as HrPayslip['breakdown'],
    inputs: {} as HrPayslip['inputs'],
  };
}

function makeSheet(pack: 'global' | 'vn', currency: string): HrRunSheet {
  const isGlobal = pack === 'global';
  return {
    run: {
      id: isGlobal ? RUN_USD : RUN_VN,
      legalEntityId: LE_ID,
      month: '2026-12',
      status: 'approved',
      workingDays: '22',
      approvedAt: '2026-12-20T00:00:00Z',
      employerName: isGlobal ? 'Acme Global Inc.' : 'Cong ty TNHH Minh Phat',
      currency,
      localizationPack: pack,
    },
    fingerprint: 'fp-test-1',
    approvable: true,
    obstacles: [],
    blocking: [],
    rules: [],
    totals: {
      gross: isGlobal ? '5000.00' : '25000000',
      employeeInsurance: isGlobal ? '0' : '2625000',
      taxableIncome: isGlobal ? '5000.00' : '11375000',
      pit: isGlobal ? '500.00' : '850000',
      net: isGlobal ? '4500.00' : '21525000',
      employerInsurance: isGlobal ? '0' : '5375000',
      unionFee: isGlobal ? '0' : '500000',
      employerCost: isGlobal ? '5000.00' : '30875000',
    },
    lines: [
      {
        id: LINE_USD,
        employeeId: EMP_1,
        employeeName: isGlobal ? 'Alice Morgan' : 'Nguyen Van An',
        kind: 'pay',
        status: 'calculated',
        flags: [],
        checks: [],
        refusal: null,
        note: null,
        adjustsMonth: null,
        figures: {
          gross: isGlobal ? '5000.00' : '25000000',
          employeeInsurance: isGlobal ? '0' : '2625000',
          taxableIncome: isGlobal ? '5000.00' : '11375000',
          pit: isGlobal ? '500.00' : '850000',
          net: isGlobal ? '4500.00' : '21525000',
          employerInsurance: isGlobal ? '0' : '5375000',
          unionFee: isGlobal ? '0' : '500000',
          employerCost: isGlobal ? '5000.00' : '30875000',
        },
        breakdown: makeGlobalPayslip(currency === 'JPY' ? 'JPY' : 'USD').breakdown as unknown as HrRunSheet['lines'][number]['breakdown'],
        inputs: {} as HrRunSheet['lines'][number]['inputs'],
      },
    ],
  };
}

describe('Stage 40 S40-3 (#11629): Web Global Mode HR & Multi-Currency Core Payroll', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  describe('1. Org baseCurrency formatting helper (hr-currency.ts)', () => {
    it('formats USD (2dp), JPY (0dp), KWD (3dp), and VND (0dp) without JS float arithmetic', () => {
      expect(hrCurrencyMinorUnits('USD')).toBe(2);
      expect(hrCurrencyMinorUnits('EUR')).toBe(2);
      expect(hrCurrencyMinorUnits('GBP')).toBe(2);
      expect(hrCurrencyMinorUnits('SGD')).toBe(2);
      expect(hrCurrencyMinorUnits('JPY')).toBe(0);
      expect(hrCurrencyMinorUnits('KRW')).toBe(0);
      expect(hrCurrencyMinorUnits('VND')).toBe(0);
      expect(hrCurrencyMinorUnits('KWD')).toBe(3);

      const usd = formatHrMoney('5000.5', { currency: 'USD', locale: 'en' });
      expect(usd).toContain('5,000.50');
      expect(usd).not.toContain('VND');
      expect(usd).not.toContain('₫');

      const jpy = formatHrMoney('500000', { currency: 'JPY', locale: 'en' });
      expect(jpy).toContain('500,000');
      expect(jpy).not.toContain('.00');
      expect(jpy).not.toContain('VND');

      const kwd = formatHrMoney('1250.375', { currency: 'KWD', locale: 'en' });
      expect(kwd).toContain('1,250.375');

      const vnd = formatHrMoney('15000000', { currency: 'VND', locale: 'vi' });
      expect(vnd).toContain('15.000.000');

      expect(formatHrSignedMoney('0.00', { currency: 'USD', locale: 'en' })).not.toMatch(/^[+-]/);
      expect(formatHrSignedMoney('250.25', { currency: 'USD', locale: 'en' })).toMatch(/^\+/);
      expect(formatHrSignedMoney('-100', { currency: 'JPY', locale: 'en' })).toMatch(/^-/);
    });

    it('validates amount decimal precision against CURRENCY_MINOR_UNITS, parses grouped amounts safely, and scales presets', () => {
      expect(isValidHrCurrencyAmount('150.25', 'USD')).toBe(true);
      expect(isValidHrCurrencyAmount('150.255', 'USD')).toBe(false);
      expect(isValidHrCurrencyAmount('5000', 'JPY')).toBe(true);
      expect(isValidHrCurrencyAmount('5000.5', 'JPY')).toBe(false);
      expect(isValidHrCurrencyAmount('5.000', 'JPY')).toBe(false);
      expect(isValidHrCurrencyAmount('120.125', 'KWD')).toBe(true);
      expect(isValidHrCurrencyAmount('120.1255', 'KWD')).toBe(false);

      // Grouped thousands must never be silently divided by 1,000
      expect(normalizeHrCurrencyInput('5,000', 'JPY', 'en')).toBe('5000');
      expect(normalizeHrCurrencyInput('1,500', 'USD', 'en')).toBe('1500');
      expect(normalizeHrCurrencyInput('1,500.50', 'USD', 'en')).toBe('1500.50');
      expect(normalizeHrCurrencyInput('1.500', 'USD', 'vi')).toBe('1500');
      expect(normalizeHrCurrencyInput('1.500,50', 'USD', 'vi')).toBe('1500.50');
      expect(normalizeHrCurrencyInput('1,250.375', 'KWD', 'en')).toBe('1250.375');
      // Reject ambiguous / over-precision decimal inputs
      expect(normalizeHrCurrencyInput('5.000', 'JPY', 'en')).toBe('');
      expect(normalizeHrCurrencyInput('1.500', 'USD', 'en')).toBe('');
      expect(normalizeHrCurrencyInput('12,50', 'USD', 'en')).toBe('');

      expect(hrGrossSalaryPresets('USD')).toEqual(['3000', '5000', '8000', '12000']);
      expect(hrGrossSalaryPresets('JPY')).toEqual(['300000', '450000', '600000', '900000']);
      expect(hrGrossSalaryPresets('VND')).toEqual(['10000000', '15000000', '25000000', '40000000']);
    });
  });

  describe('2. HrGlobalDeductionRulesDrawer CRUD & zero-rule empty state', () => {
    it('renders zero-setup empty state explaining 0 rules default and hides for non-admin', () => {
      const emptyList: HrGlobalDeductionRuleListResult = {
        legalEntityId: LE_ID,
        currency: 'USD',
        localizationPack: 'global',
        rules: [],
        truncated: false,
      };
      const html = renderUi(
        <HrGlobalDeductionRulesDrawer
          open={true}
          onOpenChange={() => undefined}
          isOwnerOrAdmin={true}
          currency="USD"
          listOverride={emptyList}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('data-testid="hr-global-deduction-rules-drawer"');
      expect(html).toContain('data-testid="hr-global-deduction-empty"');
      expect(html).toContain('Zero rules needed by default');
      expect(html).toContain('0 rules by default');
      expect(html).toContain('USD');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('₫');

      const hiddenForMember = renderUi(
        <HrGlobalDeductionRulesDrawer
          open={true}
          onOpenChange={() => undefined}
          isOwnerOrAdmin={false}
          currency="USD"
          listOverride={emptyList}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(hiddenForMember).toBe('');
    });

    it('renders active rules in org currency and validates flat/pct CRUD payloads', () => {
      const ruleList: HrGlobalDeductionRuleListResult = {
        legalEntityId: LE_ID,
        currency: 'USD',
        localizationPack: 'global',
        rules: [
          {
            id: RULE_1,
            legalEntityId: LE_ID,
            code: 'HEALTH_PLAN',
            label: 'Health Insurance Co-Pay',
            kind: 'benefit_deduction',
            calcMode: 'flat',
            flatAmount: '150.00',
            ratePct: null,
            currency: 'USD',
            appliesToAll: true,
            employeeId: null,
            employeeName: null,
            active: true,
            note: 'Monthly voluntary medical plan',
            createdBy: null,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
          },
        ],
        truncated: false,
      };
      const html = renderUi(
        <HrGlobalDeductionRulesDrawer
          open={true}
          onOpenChange={() => undefined}
          isOwnerOrAdmin={true}
          currency="USD"
          listOverride={ruleList}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('HEALTH_PLAN');
      expect(html).toContain('Health Insurance Co-Pay');
      expect(html).toContain('$150.00');
      expect(html).toContain('data-testid="hr-global-rule-edit-HEALTH_PLAN"');
      expect(html).toContain('data-testid="hr-global-rule-archive-HEALTH_PLAN"');
      expect(html).toContain('max-md:min-h-11');

      const draft = draftFromGlobalDeductionRule(ruleList.rules[0]!, 'en');
      const validFlat = buildGlobalDeductionRulePayload(draft, 'USD', LE_ID, 'en');
      expect('payload' in validFlat).toBe(true);
      if ('payload' in validFlat) {
        expect(validFlat.payload).toMatchObject({
          id: RULE_1,
          code: 'HEALTH_PLAN',
          calcMode: 'flat',
          flatAmount: '150.00',
          ratePct: null,
          appliesToAll: true,
          employeeId: null,
        });
      }

      // Edit round-trip in vi locale preserves canonical amounts without 1,000x inflation or rejection
      const viUsdDraft = draftFromGlobalDeductionRule(ruleList.rules[0]!, 'vi');
      expect(viUsdDraft.flatAmount).toBe('150,00');
      const viUsdRes = buildGlobalDeductionRulePayload(viUsdDraft, 'USD', LE_ID, 'vi');
      expect('payload' in viUsdRes && viUsdRes.payload.flatAmount).toBe('150.00');

      const kwdRule = {
        ...ruleList.rules[0]!,
        code: 'KWD_PLAN',
        flatAmount: '185.500',
        currency: 'KWD',
      };
      const viKwdDraft = draftFromGlobalDeductionRule(kwdRule, 'vi');
      expect(viKwdDraft.flatAmount).toBe('185,500');
      const viKwdRes = buildGlobalDeductionRulePayload(viKwdDraft, 'KWD', LE_ID, 'vi');
      expect('payload' in viKwdRes && viKwdRes.payload.flatAmount).toBe('185.500');

      const enKwdDraft = draftFromGlobalDeductionRule(kwdRule, 'en');
      expect(enKwdDraft.flatAmount).toBe('185.500');
      const enKwdRes = buildGlobalDeductionRulePayload(enKwdDraft, 'KWD', LE_ID, 'en');
      expect('payload' in enKwdRes && enKwdRes.payload.flatAmount).toBe('185.500');

      // Grouped thousands in drawer payload builder preserve full amount across locales
      const groupedJpy = buildGlobalDeductionRulePayload(
        { ...emptyGlobalDeductionDraft(), code: 'COMMUTE', label: 'Commute', calcMode: 'flat', flatAmount: '5,000' },
        'JPY',
        LE_ID,
        'en',
      );
      expect('payload' in groupedJpy && groupedJpy.payload.flatAmount).toBe('5000');

      const groupedUsd = buildGlobalDeductionRulePayload(
        { ...emptyGlobalDeductionDraft(), code: 'BENEFIT', label: 'Benefit', calcMode: 'flat', flatAmount: '1,500' },
        'USD',
        LE_ID,
        'en',
      );
      expect('payload' in groupedUsd && groupedUsd.payload.flatAmount).toBe('1500');

      const groupedVi = buildGlobalDeductionRulePayload(
        { ...emptyGlobalDeductionDraft(), code: 'BENEFIT_VI', label: 'Benefit VI', calcMode: 'flat', flatAmount: '1.500' },
        'USD',
        LE_ID,
        'vi',
      );
      expect('payload' in groupedVi && groupedVi.payload.flatAmount).toBe('1500');

      // JPY rejects fractional flat amount
      const badJpy = buildGlobalDeductionRulePayload(
        { ...emptyGlobalDeductionDraft(), code: 'TAX', label: 'Tax', calcMode: 'flat', flatAmount: '50.5' },
        'JPY',
      );
      expect(badJpy).toEqual({ errorKey: 'validation.flatAmount' });

      // Specific employee requires employeeId
      const missingEmp = buildGlobalDeductionRulePayload(
        { ...emptyGlobalDeductionDraft(), code: 'TAX', label: 'Tax', calcMode: 'pct_of_gross', ratePct: '10', appliesToAll: false },
        'USD',
      );
      expect(missingEmp).toEqual({ errorKey: 'validation.employeeId' });
    });

    it('renders flat-amount input and hint cleanly when editing an existing flat deduction rule without ReferenceError', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const ruleList: HrGlobalDeductionRuleListResult = {
        legalEntityId: LE_ID,
        currency: 'USD',
        localizationPack: 'global',
        rules: [
          {
            id: RULE_1,
            legalEntityId: LE_ID,
            code: 'HEALTH_PLAN',
            label: 'Health Insurance Co-Pay',
            kind: 'benefit_deduction',
            calcMode: 'flat',
            flatAmount: '150.00',
            ratePct: null,
            currency: 'USD',
            appliesToAll: true,
            employeeId: null,
            employeeName: null,
            active: true,
            note: 'Monthly voluntary medical plan',
            createdBy: null,
            createdAt: '2026-12-01T00:00:00Z',
            updatedAt: '2026-12-01T00:00:00Z',
          },
        ],
        truncated: false,
      };

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="USD">
                  <HrGlobalDeductionRulesDrawer
                    open={true}
                    onOpenChange={() => undefined}
                    isOwnerOrAdmin={true}
                    currency="USD"
                    listOverride={ruleList}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        const editBtn = container.querySelector('[data-testid="hr-global-rule-edit-HEALTH_PLAN"]');
        expect(editBtn).toBeTruthy();
        await act(async () => {
          editBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const flatInput = container.querySelector('[data-testid="hr-global-rule-flat-amount"]');
        expect(flatInput?.value).toBe('150.00');
        expect(container.textContent).toContain('USD');
        expect(container.textContent).toContain('2');
      } finally {
        await domHarness.teardownScopedDom();
      }
    });
  });

  describe('3. HrGlobalPayrollClosePanel: PDF, step-up CSV, GL posting, Ly 3 badges & #1210', () => {
    it('renders USD run badge, English PDF, CSV export, GL posting, and Ly 3 checks (AI-on & AI-off, zero Ask Ly)', () => {
      const settlement: PayrollSettlement = {
        runId: RUN_USD,
        posting: { status: 'pending', proposalId: PROPOSAL_1 },
        payments: {
          net_pay: { status: 'none', proposalId: null },
          insurance: { status: 'none', proposalId: null },
          tax: { status: 'none', proposalId: null },
          union: { status: 'none', proposalId: null },
        },
      };
      for (const aiOn of [true, false]) {
        const html = renderUi(
          <HrGlobalPayrollClosePanel
            runId={RUN_USD}
            month="2026-12"
            runStatus="approved"
            currency="USD"
            orgSlug="acme-us"
            isOwnerOrAdmin={true}
            lines={[{ id: LINE_USD, employeeName: 'Alice Morgan', kind: 'pay', status: 'calculated', net: '4500.00' }]}
            onOpenDeductionRules={() => undefined}
            briefOverride={makeGlobalBrief(aiOn)}
            aiStatusOverride={{ aiStopped: !aiOn, aiBudgetSpent: false }}
            settlementOverride={settlement}
            csvResultOverride={{
              runId: RUN_USD,
              month: '2026-12',
              currency: 'USD',
              filename: 'payroll-2026-12-usd.csv',
              contentType: 'text/csv; charset=utf-8',
              rowCount: 1,
              missingBankCount: 1,
              totalAmount: '4500.00',
              csv: 'employee,amount\nAlice Morgan,4500.00\n',
            }}
          />,
          { locale: 'en', currency: 'USD' },
        );

        expect(html).toContain('data-testid="hr-global-payroll-close-panel"');
        expect(html).toContain('data-testid="hr-global-close-currency-badge"');
        expect(html).toContain('USD (2 dp)');
        expect(html).toContain('data-testid="hr-global-payslip-pdf-btn"');
        expect(html).toContain('data-testid="hr-global-csv-export-btn"');
        expect(html).toContain('$4,500.00');
        expect(html).toContain('data-testid="hr-global-gl-proposal-link"');
        expect(html).toContain('data-testid="hr-global-check-global_missing_payout_details"');
        expect(html).toContain('data-testid="hr-global-missing-payout-employees-link"');
        expect(html).toContain('data-testid="hr-global-check-global_net_variance_outlier"');
        expect(html).toContain('data-testid="hr-global-check-global_vn_statutory_leak_guard"');
        expect(html).toContain('E2');
        if (aiOn) {
          expect(html).toContain('AI draft - human review required');
        } else {
          expect(html).toContain('Deterministic summary (AI off)');
        }
        expect(html).not.toContain('VND');
        expect(html).not.toContain('₫');
        // #1210 Vy-only rule: strictly zero Ask Ly / Hỏi Ly / chatbot / assistant labels
        expect(html).not.toMatch(/Ask Ly|Hỏi Ly|chatbot|assistant/i);
      }

      // Fail-closed for non-admin
      const memberHtml = renderUi(
        <HrGlobalPayrollClosePanel
          runId={RUN_USD}
          month="2026-12"
          runStatus="approved"
          currency="USD"
          orgSlug="acme-us"
          isOwnerOrAdmin={false}
          briefOverride={makeGlobalBrief(true)}
          settlementOverride={settlement}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(memberHtml).toBe('');
    });
  });

  describe('4. /hr/payroll & /hr/declarations Global gating vs Vietnam parity', () => {
    it('renders Global USD payroll sheet with zero VND leaks and hides VN statutory panels', () => {
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_USD }], makeSheet('global', 'USD'));
      const html = renderUi(
        <Sheet
          runId={RUN_USD}
          approvedRuns={[]}
          onBack={() => undefined}
          orgSlug="acme-us"
          isOwnerOrAdmin={true}
          isGlobalOrg={true}
          orgCurrency="USD"
          onOpenDeductionRules={() => undefined}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).toContain('$5,000.00');
      expect(html).toContain('$4,500.00');
      expect(html).toContain('data-testid="hr-run-currency-badge"');
      expect(html).toContain('data-testid="hr-global-payroll-close-panel"');
      expect(html).not.toContain('data-testid="hr-bank-file"');
      expect(html).not.toContain('data-testid="hr-payroll-vietqr"');
      expect(html).not.toContain('data-testid="hr-13th-month-toggle"');
      expect(html).not.toContain('data-testid="hr-payroll-gl-reconcile-card"');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('₫');

      // Draft Global USD sheet & Add Employee TermsFields also render USD labels with zero VND leaks
      const draftUsdSheet = makeSheet('global', 'USD');
      draftUsdSheet.run.status = 'draft';
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_USD }], draftUsdSheet);
      const draftHtml = renderUi(
        <Sheet
          runId={RUN_USD}
          approvedRuns={[]}
          onBack={() => undefined}
          orgSlug="acme-us"
          isOwnerOrAdmin={true}
          isGlobalOrg={true}
          orgCurrency="USD"
          onOpenDeductionRules={() => undefined}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(draftHtml).toContain('Amount (USD)');
      expect(draftHtml).not.toContain('VND');
      expect(draftHtml).not.toContain('₫');

      const termsHtml = renderUi(
        <TermsFields id="add-emp-usd" value={blankTerms()} onChange={() => undefined} defaultExpanded={true} />,
        { locale: 'en', currency: 'USD' },
      );
      expect(termsHtml).toContain('Base wage (USD per month)');
      expect(termsHtml).toContain('Probation wage (USD per month)');
      expect(termsHtml).not.toContain('VND');
      expect(termsHtml).not.toContain('₫');
    });

    it('preserves 100% Vietnam (vn) payroll sheet UX including bank export & VietQR', () => {
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_VN }], makeSheet('vn', 'VND'));
      const html = renderUi(
        <Sheet
          runId={RUN_VN}
          approvedRuns={[]}
          onBack={() => undefined}
          orgSlug="minh-phat"
          isOwnerOrAdmin={true}
          isGlobalOrg={false}
          orgCurrency="VND"
        />,
        { locale: 'vi', currency: 'VND' },
      );
      expect(html).toContain('25.000.000');
      expect(html).toContain('21.525.000');
      expect(html).toContain('data-testid="hr-bank-file"');
      expect(html).toContain('data-testid="hr-payroll-gl-reconcile-card"');
      expect(html).not.toContain('data-testid="hr-global-payroll-close-panel"');
    });

    it('keeps a historical vn run rendered as Vietnam even after the org switches to Global Mode', () => {
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'sheet', { runId: RUN_VN }], makeSheet('vn', 'VND'));
      const html = renderUi(
        <Sheet
          runId={RUN_VN}
          approvedRuns={[]}
          onBack={() => undefined}
          orgSlug="switched-org"
          isOwnerOrAdmin={true}
          isGlobalOrg={true}
          orgCurrency="VND"
        />,
        { locale: 'en', currency: 'VND' },
      );
      expect(html).toContain('data-testid="hr-bank-file"');
      expect(html).toContain('data-testid="hr-payroll-gl-reconcile-card"');
      expect(html).not.toContain('data-testid="hr-global-payroll-close-panel"');
    });

    it('renders /hr/payroll overview in JPY for Global org with zero VND and hides VN close hub', () => {
      const jpyRun: HrRunSummary = {
        id: RUN_USD,
        legalEntityId: LE_ID,
        month: '2026-12',
        status: 'draft',
        workingDays: '22',
        approvedAt: null,
        lines: 3,
        refused: 0,
        currency: 'JPY',
        localizationPack: 'global',
        totals: {
          gross: '1500000',
          employeeInsurance: '0',
          taxableIncome: '1500000',
          pit: '150000',
          net: '1350000',
          employerInsurance: '0',
          unionFee: '0',
          employerCost: '1500000',
        },
      };
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'tokyo-craft',
        localizationPack: 'global',
        countryCode: 'JP',
        baseCurrency: 'JPY',
      });
      cache.current.setQueryData(['me', 'get', {}], {
        orgs: [{ slug: 'tokyo-craft', role: 'owner' }],
      });
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], [jpyRun]);
      const html = renderUi(<HrPayrollContent orgSlug="tokyo-craft" />, {
        locale: 'en',
        currency: 'JPY',
      });
      expect(html).toContain('1,350,000');
      expect(html).toContain('JPY (0 dp)');
      expect(html).toContain('data-testid="hr-global-payroll-close-panel"');
      expect(html).not.toContain('data-testid="hr-payroll-close-hub"');
      expect(html).not.toContain('VND');
      expect(html).not.toContain('₫');
    });

    it('hides Vietnam statutory BHXH/PIT/filing panels on /hr/declarations for Global orgs', () => {
      cache.current.setQueryData(['org', 'get', {}], {
        slug: 'acme-us',
        localizationPack: 'global',
        countryCode: 'US',
        baseCurrency: 'USD',
      });
      const html = renderUi(<HrDeclarationsContent orgSlug="acme-us" />, {
        locale: 'en',
        currency: 'USD',
      });
      expect(html).toContain('data-testid="hr-declarations-global-hidden"');
      expect(html).not.toContain('data-testid="hr-decl-kind"');
      expect(html).not.toContain('data-testid="hr-filing-pack-card"');
    });

    it('defaults recurring allowances amount to empty with disabled submit and no VN PIT cap in USD orgs', () => {
      const html = renderUi(
        <HrRecurringAllowancesPanel
          legalEntityId={LE_ID}
          employeesOverride={[{ id: EMP_1, name: 'Alice Morgan' }]}
          allowancesOverride={[]}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(html).not.toContain('730000');
      expect(html).not.toContain('50000');
      expect(html).not.toContain('data-testid="hr-allowance-exempt"');
      expect(html).not.toContain('data-testid="hr-allowance-taxable-preview"');
      expect(html).toMatch(/disabled=""[^>]*data-testid="hr-allowance-submit"|data-testid="hr-allowance-submit"[^>]*disabled=""/);
    });

    it('parses grouped payroll line money inputs cleanly in both en and vi locales', () => {
      const baseEn = stateOf({ bonus: '150.50', advance: '0' }, 'en');
      expect(baseEn.bonus).toBe('150.50');
      const groupedEn = {
        ...baseEn,
        bonus: '1,500',
        allowances: [{ label: 'Commute', amount: '1,250.50', type: 'other' as const, namedInContract: true }],
      };
      expect(formOk(groupedEn, 'USD', 'en')).toBe(true);
      const parsedEn = inputsOf(groupedEn, 'USD', 'en');
      expect(parsedEn.bonus).toBe('1500');
      expect(parsedEn.allowances[0]?.amount).toBe('1250.50');

      const baseVi = stateOf({ bonus: '150.50', advance: '0' }, 'vi');
      expect(baseVi.bonus).toBe('150,50');
      expect(formOk(baseVi, 'USD', 'vi')).toBe(true);
      expect(inputsOf(baseVi, 'USD', 'vi').bonus).toBe('150.50');

      const groupedVi = {
        ...baseVi,
        bonus: '1.500',
        deductions: [{ label: 'Equipment', amount: '2.500,25', kind: 'other' as const }],
      };
      expect(formOk(groupedVi, 'USD', 'vi')).toBe(true);
      const parsedVi = inputsOf(groupedVi, 'USD', 'vi');
      expect(parsedVi.bonus).toBe('1500');
      expect(parsedVi.deductions[0]?.amount).toBe('2500.25');

      // Contract-capped 2-decimal endpoints reject 3-decimal KWD inputs instead of silently dropping to 0
      expect(normalizeHrCurrencyInput('100.125', 'KWD', 'en', 2)).toBe('');
      expect(normalizeHrCurrencyInput('100.12', 'KWD', 'en', 2)).toBe('100.12');

      // Unchanged stored fractional VND allowance stays valid when editing an unrelated field
      const vndInitial = stateOf(
        { bonus: '0', allowances: [{ label: 'Meal', amount: '1234.5', type: 'lunch', namedInContract: true }] },
        'vi',
      );
      expect(vndInitial.allowances[0]?.amount).toBe('1234,5');
      const vndEdited = { ...vndInitial, bonus: '500.000' };
      expect(formOk(vndEdited, 'VND', 'vi', vndInitial)).toBe(true);
      const vndPayload = inputsOf(vndEdited, 'VND', 'vi', vndInitial);
      expect(vndPayload.bonus).toBe('500000');
      expect(vndPayload.allowances[0]?.amount).toBe('1234.5');

      // InputsForm renders interpolated validation message in both en and vi when an amount is invalid
      const invalidLine = {
        ...makeSheet('global', 'USD').lines[0]!,
        inputs: { bonus: 'invalid', advance: '0' },
      };
      const enErrHtml = renderUi(
        <InputsForm line={invalidLine} currency="USD" onDone={() => undefined} />,
        { locale: 'en', currency: 'USD' },
      );
      expect(enErrHtml).toContain('Enter a valid non-negative amount in USD (max 2 decimal places).');
      expect(enErrHtml).not.toContain('hrPayroll.globalDeductionRules.validation.flatAmount');

      const viErrHtml = renderUi(
        <InputsForm line={invalidLine} currency="USD" onDone={() => undefined} />,
        { locale: 'vi', currency: 'USD' },
      );
      expect(viErrHtml).toContain('Nhập số tiền không âm hợp lệ theo USD (tối đa 2 chữ số thập phân).');
      expect(viErrHtml).not.toContain('hrPayroll.globalDeductionRules.validation.flatAmount');
    });

    it('preserves currency minor units in budget planner payloads (USD 2 dp, JPY 0 dp) and per-worked-day previews', () => {
      // USD monthly cap with cents: 5000.50 * 12 = 60006.00 (not 5001 * 12 = 60012)
      const usdCap = buildAnnualOrgBudgetUpsertInput({
        fiscalYear: 2026,
        currency: 'USD',
        manualMonthlyCapVnd: '5000.50',
        manualCapEdited: true,
      });
      expect(usdCap.monthlyCapVnd).toBe('5000.50');
      expect(usdCap.payload.payrollCapVnd).toBe('60006.00');

      // USD target revenue + ratio preserves cents
      const usdRatio = buildAnnualOrgBudgetUpsertInput({
        fiscalYear: 2026,
        currency: 'USD',
        targetMonthlyRevenueVnd: '20001.50',
        targetPayrollPctOfRevenue: '25',
        targetRevEdited: true,
        targetPctEdited: true,
      });
      expect(usdRatio.monthlyCapVnd).toBe('5000.38');
      expect(usdRatio.payload.payrollCapVnd).toBe('60004.56');
      expect(usdRatio.payload.targetRevenueVnd).toBe('240018.00');

      // Prefill & seed baseline keep USD cents
      expect(
        keptMonthlyCapFromSeedResult(
          {
            baselineMonthlyCapVnd: '0',
            plans: [{ periodMonth: null, payrollCapVnd: '60006.00' } as never],
            currency: 'USD',
          },
          'USD',
        ),
      ).toBe('5000.50');
      expect(
        buildSeedBaselineInput({
          fiscalYear: 2026,
          currency: 'USD',
          existingPlan: {
            targetRevenueVnd: '240018.00',
            targetPayrollPctOfRevenue: '25',
            employerBurdenIncluded: true,
            note: null,
          },
        }).targetRevenueVnd,
      ).toBe('20001.50');

      // JPY rounds to 0 decimal places
      const jpyCap = buildAnnualOrgBudgetUpsertInput({
        fiscalYear: 2026,
        currency: 'JPY',
        manualMonthlyCapVnd: '500000',
        manualCapEdited: true,
      });
      expect(jpyCap.monthlyCapVnd).toBe('500000');
      expect(jpyCap.payload.payrollCapVnd).toBe('6000000');

      // Per-worked-day allowance preview uses currency minorUnits (5.25 * 26 = 136.50, not 137)
      const perDayUsd = computePerWorkedDayAllowancePreview({
        code: 'lunch',
        dailyRateStr: '5.25',
        dailyExemptStr: '',
        standardWorkingDaysStr: '26',
        prorateCapDaysStr: '',
        refMonth: '2026-12',
        minorUnits: 2,
      });
      expect(perDayUsd.valid).toBe(true);
      expect(perDayUsd.estimatedMonthlyTotal).toBe('136.50');
    });

    it('parses employee terms wage inputs in vi locale for USD orgs without 100x inflation', () => {
      const viUsdTerms = {
        ...blankTerms(),
        baseWage: '1.500,50',
        probationWage: '1.275,40',
      };
      expect(termsValid(viUsdTerms, 'USD', 'vi')).toBe(true);
      const payload = buildEmploymentPayload(viUsdTerms, 'USD', 'vi');
      expect(payload.baseWage).toBe('1500.50');
      expect(payload.probationWage).toBe('1275.40');

      const viUsdHourly = {
        ...blankTerms(),
        payBasis: 'hourly' as const,
        hourlyRate: '25,75',
      };
      expect(termsValid(viUsdHourly, 'USD', 'vi')).toBe(true);
      expect(buildEmploymentPayload(viUsdHourly, 'USD', 'vi').hourlyRate).toBe('25.75');

      // 3-decimal KWD wages are accepted up to backend zHrWage scale
      const kwdTerms = {
        ...blankTerms(),
        baseWage: '1500.125',
      };
      expect(termsValid(kwdTerms, 'KWD', 'en')).toBe(true);
      expect(buildEmploymentPayload(kwdTerms, 'KWD', 'en').baseWage).toBe('1500.125');

      // Contract renewal drawer parses vi + USD 1500,50 -> 1500.50 without 100x inflation and keeps KWD 3 dp
      const previewStub = {
        employeeId: EMP_1,
        displayName: 'Alice Morgan',
        legalEntityId: LE_ID,
        departmentName: null,
        jobTitle: null,
        isForeign: false,
        current: {
          id: '00000000-0000-7000-8000-000000009999',
          effectiveFrom: '2026-01-01',
          contractType: 'fixed_term' as const,
          region: 'I' as const,
          baseWage: '1500.00',
          payFunction: 'admin' as const,
          payBasis: 'monthly' as const,
          hourlyRate: null,
          pieceRate: null,
          scheduledHoursPerDay: null,
          taxResident: true,
          contractForm: 'electronic' as const,
          termMonths: 12,
          contractEndOn: '2026-12-31',
          fixedTermSequence: 1,
          probationRoleTier: null,
          probationEndOn: null,
          probationWage: null,
        },
        latestProbationReview: null,
        art20: {
          consecutiveFixedTermCount: 1,
          mustConvertToIndefinite: false,
          activeFixedTermSequence: 1,
          nextFixedTermSequence: 2 as const,
          recommendedContractType: 'fixed_term' as const,
          activeContractStartDate: '2026-01-01',
          activeFixedTermEndOn: '2026-12-31',
        },
        suggested: {
          mode: 'contract_renewal' as const,
          effectiveFrom: '2027-01-01',
          contractType: 'fixed_term' as const,
          contractForm: 'electronic' as const,
          termMonths: 12,
          contractEndOn: '2027-12-31',
          fixedTermSequence: 2,
          region: 'I' as const,
          payFunction: 'admin' as const,
          payBasis: 'monthly' as const,
          baseWage: '1500.00',
          hourlyRate: null,
          pieceRate: null,
          scheduledHoursPerDay: null,
          taxResident: true,
        },
      };
      const viRenewalForm = buildRenewalFormState(previewStub as never, 'vi', 'USD');
      expect(viRenewalForm.baseWage).toBe('1500,00');
      const editedViRenewal = { ...viRenewalForm, baseWage: '1500,50' };
      const viRenewalVal = evaluateLocalRenewalState(editedViRenewal, previewStub, 'USD', 'vi', viRenewalForm);
      expect(viRenewalVal.wageInvalid).toBe(false);
      expect(
        buildRenewCommandInput(EMP_1, editedViRenewal, previewStub.current.id, 'USD', 'vi', viRenewalForm)
          .baseWage,
      ).toBe('1500.50');

      // VND monthly prefill strips Postgres numeric(20,2) trailing .00 so ordinary edits stay valid in both locales
      const vndPreviewStub = {
        ...previewStub,
        suggested: { ...previewStub.suggested, baseWage: '18500000.00' },
      };
      for (const loc of ['vi', 'en'] as const) {
        const vndForm = buildRenewalFormState(vndPreviewStub as never, loc, 'VND');
        expect(vndForm.baseWage).toBe('18500000');
        const editedVnd = { ...vndForm, baseWage: '19500000' };
        expect(evaluateLocalRenewalState(editedVnd, vndPreviewStub, 'VND', loc, vndForm).wageInvalid).toBe(false);
        expect(
          buildRenewCommandInput(EMP_1, editedVnd, vndPreviewStub.current.id, 'VND', loc, vndForm).baseWage,
        ).toBe('19500000');
      }

      const kwdRenewal = { ...viRenewalForm, baseWage: '1500.125' };
      expect(evaluateLocalRenewalState(kwdRenewal, previewStub, 'KWD', 'en').wageInvalid).toBe(false);
      expect(buildRenewCommandInput(EMP_1, kwdRenewal, previewStub.current.id, 'KWD', 'en').baseWage).toBe(
        '1500.125',
      );

      // Fractional hourly & piece rates in VND remain valid up to 4 decimals in both en and vi locales
      expect(normalizeHrRateInput('28,846.15', 'en')).toBe('28846.15');
      expect(normalizeHrRateInput('28.846,15', 'vi')).toBe('28846.15');
      expect(normalizeHrRateInput('125.5', 'en')).toBe('125.5');
      expect(normalizeHrRateInput('125,5', 'vi')).toBe('125.5');

      const vndHourlyTerms = { ...blankTerms(), payBasis: 'hourly' as const, hourlyRate: '28.846,15' };
      expect(termsValid(vndHourlyTerms, 'VND', 'vi')).toBe(true);
      expect(buildEmploymentPayload(vndHourlyTerms, 'VND', 'vi').hourlyRate).toBe('28846.15');

      const vndPieceTerms = { ...blankTerms(), payBasis: 'piece_rate' as const, pieceRate: '125.5' };
      expect(termsValid(vndPieceTerms, 'VND', 'en')).toBe(true);
      expect(buildEmploymentPayload(vndPieceTerms, 'VND', 'en').pieceRate).toBe('125.5');

      const vndHourlyRenewal = {
        ...viRenewalForm,
        payBasis: 'hourly' as const,
        baseWage: '0',
        hourlyRate: '28.846,15',
      };
      expect(evaluateLocalRenewalState(vndHourlyRenewal, previewStub, 'VND', 'vi').wageInvalid).toBe(false);
      expect(buildRenewCommandInput(EMP_1, vndHourlyRenewal, previewStub.current.id, 'VND', 'vi').hourlyRate).toBe(
        '28846.15',
      );
    });

    it('gates sales commissions as VND-only in USD orgs and enforces 2-decimal cap on KWD attendance bonus policies', async () => {
      const usdCommHtml = renderUi(
        <HrSalesCommissionWorkbench
          mode="admin"
          initialMonth="2026-12"
          listOverride={{
            periodMonth: '2026-12',
            summary: {
              periodMonth: '2026-12',
              eligibleRevenueVnd: '50000000',
              grossCommissionVnd: '2500000',
              totalClawbackVnd: '0',
              payableCommissionVnd: '2500000',
              carryoverClawbackVnd: '0',
              art102FloorApplied: false,
              draftCount: 0,
              approvedCount: 1,
              unsyncedApprovedCount: 1,
              syncedCount: 0,
            } as never,
            items: [
              {
                id: '00000000-0000-7000-8000-000000007001',
                employeeId: EMP_1,
                employeeName: 'Alice Morgan',
                departmentName: 'Sales',
                periodMonth: '2026-12',
                lineKind: 'commission',
                status: 'approved',
                settlementState: 'paid',
                eligibleRevenueVnd: '50000000',
                commissionRatePct: '5',
                commissionAmountVnd: '2500000',
                sourceOrderNumber: 'SO-001',
                payrollSynced: false,
                clawbackReason: null,
                note: null,
                createdAt: '2026-12-01T00:00:00Z',
              } as never,
            ],
          } as never}
          plansOverride={{ plans: [] } as never}
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(usdCommHtml).toContain('data-testid="hr-commission-vnd-only-notice"');
      expect(usdCommHtml).not.toContain('$2,500,000.00');
      expect(usdCommHtml).toContain('2,500,000');
      expect(usdCommHtml).not.toContain('data-testid="hr-commission-plans-toggle"');
      expect(usdCommHtml).not.toContain('data-testid="hr-commission-manual-toggle"');

      // KWD attendance bonus policy rejects 3-decimal 10.125 with inline error while accepting 10.12
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      (globalThis.document as unknown as Record<string, unknown>).oninput = null;
      (globalThis.document as unknown as Record<string, unknown>).onchange = null;
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const typeBonus = async (next: string) => {
        const input = container.querySelector('[data-testid="hr-attendance-policy-amount"]');
        if (!input) throw new Error('Expected attendance policy amount input');
        await act(async () => {
          typeFakeInput(input, next);
        });
      };

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="KWD">
                  <HrAttendancePayPanel
                    legalEntityId={LE_ID}
                    runId={RUN_USD}
                    month="2026-12"
                    draft={true}
                    policiesOverride={[]}
                    previewOverride={null}
                    workLocationsOverride={[]}
                    departmentsOverride={[]}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        await typeBonus('10.125');
        expect(container.querySelector('[data-testid="hr-attendance-policy-amount-error"]')).toBeTruthy();
        await typeBonus('10.12');
        expect(container.querySelector('[data-testid="hr-attendance-policy-amount-error"]')).toBeNull();
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('previews Global USD non-resident contractor decimal payouts with 0% default withholding and zero Vietnam 20% PIT', () => {
      const globalCtvHtml = renderUi(
        <HrContractorPayoutsPanel
          contractors={[
            {
              id: '00000000-0000-7000-8000-000000008001',
              legalEntityId: LE_ID,
              displayName: 'Alex Mercer',
              contractorCode: 'CTV-US-01',
              residencyStatus: 'non_resident',
              hasTaxCode: false,
              activeCommitmentYears: [],
              status: 'active',
              erased: false,
              bankCode: null,
              hasAccountNumber: false,
              createdAt: '2026-12-01T00:00:00Z',
            } as never,
          ]}
          entities={[{ id: LE_ID, name: 'Acme US LLC', isDefault: true } as never]}
          defaultEntityId={LE_ID}
          isGlobalPack={true}
          initialPayoutsOverride={[]}
          initialFormOpenOverride={true}
          initialGrossAmountOverride="1500.50"
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(globalCtvHtml).toContain('data-testid="hr-ctv-payout-live-preview"');
      expect(globalCtvHtml).toContain('0%');
      expect(globalCtvHtml).toContain('$0.00');
      expect(globalCtvHtml).toContain('$1,500.50');
      expect(globalCtvHtml).not.toContain('20%');
      expect(globalCtvHtml).not.toContain('$300');
      expect(globalCtvHtml).not.toContain('$1,200');

      // Postgres numeric(20,2) VND prefills ('18500000.00') strip trailing .00 so VND forms stay submittable
      expect(formatHrCanonicalForLocale('18500000.00', 'vi', 'VND')).toBe('18500000');
      expect(formatHrCanonicalForLocale('18500000.00', 'en', 'VND')).toBe('18500000');
      expect(normalizeHrCurrencyInput(formatHrCanonicalForLocale('18500000.00', 'vi', 'VND'), 'VND', 'vi', 2)).toBe(
        '18500000',
      );
      expect(formatHrCanonicalForLocale('1500.50', 'vi', 'USD')).toBe('1500,50');
      expect(normalizeHrCurrencyInput(formatHrCanonicalForLocale('1500.50', 'vi', 'USD'), 'USD', 'vi', 2)).toBe(
        '1500.50',
      );
    });

    it('omits VND-scale Ly salary-advance draft amount in USD orgs and prefills blank amount on apply', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const applied: Array<{ amount: string; month: string }> = [];
      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="USD">
                  <HrSelfCoworkerCard
                    linked={true}
                    onApplyLeave={() => undefined}
                    onApplyOvertime={() => undefined}
                    onApplySalaryAdvance={(d) => applied.push({ amount: d.amount, month: d.month })}
                    initialDraftResult={{
                      ai: 'used',
                      tainted: true,
                      draft: {
                        kind: 'salary_advance',
                        month: '2026-12',
                        amount: '1000000',
                        installmentMonths: 2,
                        advanceReasonKind: 'general',
                        reason: 'Travel deposit',
                      },
                    } as never}
                  />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        expect(container.textContent).not.toContain('1,000,000');
        expect(container.textContent).toContain('enter amount on form');
        const applyBtn = container.querySelector('[data-testid="hr-my-ly-apply-salary-advance"]');
        expect(applyBtn).toBeTruthy();
        await act(async () => {
          applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(applied).toEqual([{ amount: '', month: '2026-12' }]);
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('enables HrKpiCommissionsPanel submit for valid grouped en and vi amounts and disables invalid vi dot-decimals', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      (globalThis.document as unknown as Record<string, unknown>).oninput = null;
      (globalThis.document as unknown as Record<string, unknown>).onchange = null;
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderKpi = () => (
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <OrgCurrencyProvider currency="USD">
              <HrKpiCommissionsPanel
                legalEntityId={LE_ID}
                month="2026-12"
                draft={true}
                employees={[{ id: EMP_1, name: 'Alice Morgan' }]}
                entriesOverride={[]}
              />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

      const typeAmount = async (next: string) => {
        const input = container.querySelector('[data-testid="hr-kpi-amount"]');
        if (!input) throw new Error('Expected KPI amount input');
        await act(async () => {
          typeFakeInput(input, next);
        });
      };

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(renderKpi());
        });
        expect(container.querySelector('[data-testid="hr-kpi-submit"]')?.disabled).toBe(true);
        await typeAmount('1,500');
        expect(container.querySelector('[data-testid="hr-kpi-submit"]')?.disabled).toBe(false);

        // Switch to Vietnamese locale: 1.500,50 is valid, 1500.50 is invalid
        await act(async () => {
          setActiveLocale('vi');
          root.render(renderKpi());
        });
        await typeAmount('1.500,50');
        expect(container.querySelector('[data-testid="hr-kpi-submit"]')?.disabled).toBe(false);
        await typeAmount('1500.50');
        expect(container.querySelector('[data-testid="hr-kpi-submit"]')?.disabled).toBe(true);
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('parses AdjustForm signed, grouped, and decimal amounts in en and vi locales without misreading separators', () => {
      const zeroSplit = Object.fromEntries(
        HR_INSURANCE_FUNDS.map((fund) => [fund, { employee: '0', employer: '0' }]),
      ) as Record<(typeof HR_INSURANCE_FUNDS)[number], { employee: string; employer: string }>;

      expect(sanitizeHrSignedMoneyInput('-1,500.50abc')).toBe('-1,500.50');
      expect(normalizeHrSignedCurrencyInput('-1,500.50', 'USD', 'en')).toBe('-1500.50');
      expect(normalizeHrSignedCurrencyInput('-1.500,50', 'USD', 'vi')).toBe('-1500.50');
      expect(normalizeHrSignedCurrencyInput('1500,50', 'USD', 'vi')).toBe('1500.50');
      expect(normalizeHrSignedCurrencyInput('1.500', 'USD', 'vi')).toBe('1500');
      expect(normalizeHrSignedCurrencyInput('500.000', 'VND', 'vi')).toBe('500000');
      expect(normalizeHrSignedCurrencyInput('1.5', 'VND', 'en')).toBe('');

      // Global USD adjustment in vi locale
      const globalVi = buildAdjustLinePayload({
        gross: '-1.500,50',
        pit: '-150,25',
        split: zeroSplit,
        isGlobal: true,
        currency: 'USD',
        locale: 'vi',
      });
      expect(globalVi).toEqual({
        valid: true,
        gross: '-1500.50',
        pit: '-150.25',
        employeeInsurance: '0',
        employerInsurance: '0',
        funds: [],
      });

      // Global USD adjustment in en locale
      const globalEn = buildAdjustLinePayload({
        gross: '2,250.75',
        pit: '225.00',
        split: zeroSplit,
        isGlobal: true,
        currency: 'USD',
        locale: 'en',
      });
      expect(globalEn).toEqual({
        valid: true,
        gross: '2250.75',
        pit: '225.00',
        employeeInsurance: '0',
        employerInsurance: '0',
        funds: [],
      });

      // Vietnam VND adjustment with grouped & signed fund splits in vi locale
      const vnSplit = {
        ...zeroSplit,
        retirement_death: { employee: '-400.000', employer: '-700.000' },
        health: { employee: '75.000', employer: '150.000' },
      };
      const vnRes = buildAdjustLinePayload({
        gross: '500.000',
        pit: '50.000',
        split: vnSplit,
        isGlobal: false,
        currency: 'VND',
        locale: 'vi',
      });
      expect(vnRes).toEqual({
        valid: true,
        gross: '500000',
        pit: '50000',
        employeeInsurance: '-325000',
        employerInsurance: '-550000',
        funds: [
          { fund: 'retirement_death', employee: '-400000', employer: '-700000' },
          { fund: 'health', employee: '75000', employer: '150000' },
        ],
      });

      // Invalid fractional VND fund input is rejected
      const badVn = buildAdjustLinePayload({
        gross: '500.000',
        pit: '0',
        split: { ...zeroSplit, health: { employee: '10,5', employer: '0' } },
        isGlobal: false,
        currency: 'VND',
        locale: 'vi',
      });
      expect(badVn).toEqual({ valid: false });
    });

    it('resets untouched VND defaults when org currency resolves asynchronously from undefined to USD without clobbering user edits', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      let editProbeValue: ((v: string) => void) | null = null;
      function CurrencyDefaultProbe() {
        const [untouched] = useHrCurrencyDefault((c) => (c === 'VND' ? '1000000' : ''));
        const [edited, setEdited] = useHrCurrencyDefault((c) => (c === 'VND' ? '500000' : ''));
        editProbeValue = setEdited;
        return (
          <div>
            <span data-testid="probe-untouched">{untouched}</span>
            <span data-testid="probe-edited">{edited}</span>
          </div>
        );
      }

      const renderWithCurrency = (currency?: string) => (
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <OrgCurrencyProvider currency={currency}>
              <CurrencyDefaultProbe />
              <HrRecurringAllowancesPanel
                legalEntityId={LE_ID}
                employeesOverride={[{ id: EMP_1, name: 'Alice Morgan' }]}
                allowancesOverride={[]}
              />
            </OrgCurrencyProvider>
          </I18nProvider>
        </QueryClientProvider>
      );

      try {
        setActiveLocale('en');
        // Phase 1: org.get still pending -> OrgCurrencyProvider receives undefined (falls back to VND)
        await act(async () => {
          root.render(renderWithCurrency(undefined));
        });
        expect(container.querySelector('[data-testid="probe-untouched"]')?.textContent).toBe('1000000');
        expect(container.querySelector('[data-testid="probe-edited"]')?.textContent).toBe('500000');
        const amountInputPending = container.querySelector('[data-testid="hr-allowance-amount"]');
        expect(amountInputPending?.value).toBe('730000');

        // User edits the second probe field before org.get resolves
        await act(async () => {
          editProbeValue?.('250');
        });
        expect(container.querySelector('[data-testid="probe-edited"]')?.textContent).toBe('250');

        // Phase 2: org.get resolves to USD -> untouched VND defaults clear immediately; user edit stays intact
        await act(async () => {
          root.render(renderWithCurrency('USD'));
        });
        expect(container.querySelector('[data-testid="probe-untouched"]')?.textContent).toBe('');
        expect(container.querySelector('[data-testid="probe-edited"]')?.textContent).toBe('250');
        const amountInputUsd = container.querySelector('[data-testid="hr-allowance-amount"]');
        expect(amountInputUsd?.value).toBe('');
        const submitUsd = container.querySelector('[data-testid="hr-allowance-submit"]');
        expect(submitUsd?.disabled).toBe(true);
      } finally {
        await domHarness.teardownScopedDom();
      }
    });

    it('renders USD currency labels inside both salary-advance and business-trip approval peek sheets without raw i18n keys', async () => {
      const domHarness = createScopedDomHarness();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      cache.current.setQueryData(['hr', 'salaryAdvances', 'settings', 'get', {}], {
        capPercent: '50',
        capMode: 'reject',
      });
      cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 120 }], []);
      cache.current.setQueryData(['hr', 'salaryAdvances', 'list', { limit: 100 }], [
        {
          id: '00000000-0000-7000-8000-000000006001',
          employeeId: EMP_1,
          employeeName: 'Alice Morgan',
          departmentName: 'Engineering',
          legalEntityId: LE_ID,
          month: '2026-12',
          amount: '500.00',
          reason: 'Relocation bridge',
          status: 'pending_l1',
          canApproveL1: true,
          canApproveFinal: true,
          payrollRunLocked: false,
          installments: [],
          createdAt: '2026-12-01T00:00:00Z',
        },
      ]);
      cache.current.setQueryData(['hr', 'businessTrips', 'list', { limit: 100 }], [
        {
          id: '00000000-0000-7000-8000-000000006002',
          employeeId: EMP_1,
          employeeName: 'Alice Morgan',
          legalEntityId: LE_ID,
          destination: 'Singapore',
          purpose: 'Partner onboarding',
          startOn: '2026-12-10',
          endOn: '2026-12-12',
          estimatedAllowance: '320.50',
          status: 'pending_l1',
          canApproveL1: true,
          canApproveFinal: true,
          teammateOverlaps: [],
          createdAt: '2026-12-01T00:00:00Z',
        },
      ]);

      try {
        setActiveLocale('en');
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <OrgCurrencyProvider currency="USD">
                  <HrStage6bApprovalQueues orgSlug="acme-us" />
                </OrgCurrencyProvider>
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const advPeekBtn = container.querySelector('[data-testid="hr-advance-queue-row-peek-btn"]');
        expect(advPeekBtn).toBeTruthy();
        await act(async () => {
          advPeekBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const advSheet = container.querySelector('[data-testid="hr-advance-peek-sheet"]');
        expect(advSheet?.textContent).toContain('Amount (USD)');
        expect(advSheet?.textContent).toContain('$500.00');
        expect(advSheet?.textContent).not.toContain('hrMy.stage6b.advanceAmountLabel');

        const tripPeekBtn = container.querySelector('[data-testid="hr-trip-queue-row-peek-btn"]');
        expect(tripPeekBtn).toBeTruthy();
        await act(async () => {
          tripPeekBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        const tripSheet = container.querySelector('[data-testid="hr-trip-peek-sheet"]');
        expect(tripSheet?.textContent).toContain('Estimated allowance (USD)');
        expect(tripSheet?.textContent).toContain('$320.50');
        expect(tripSheet?.textContent).not.toContain('hrMy.stage6b.tripAllowanceLabel');
      } finally {
        await domHarness.teardownScopedDom();
      }
    });
  });

  describe('5. /hr/my self-service payslip in baseCurrency & English PDF download', () => {
    it('renders USD and JPY self payslips with English PDF button and zero VN statutory lines', () => {
      cache.current.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_USD }], makeGlobalPayslip('USD'));
      const usdHtml = renderUi(
        <SelfPayslipDetail
          lineId={LINE_USD}
          onClose={() => undefined}
          isGlobalOrg={true}
          currency="USD"
        />,
        { locale: 'en', currency: 'USD' },
      );
      expect(usdHtml).toContain('$5,000.00');
      expect(usdHtml).toContain('$4,500.00');
      expect(usdHtml).toContain('data-testid="hr-my-payslip-pdf-download"');
      expect(usdHtml).toContain('data-testid="hr-my-payslip-currency-badge"');
      expect(usdHtml).toContain('Voluntary withholding');
      expect(usdHtml).not.toContain('VND');
      expect(usdHtml).not.toContain('₫');
      expect(usdHtml).not.toContain('BHXH');

      cache.current.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_JPY }], makeGlobalPayslip('JPY'));
      const jpyHtml = renderUi(
        <SelfPayslipDetail
          lineId={LINE_JPY}
          onClose={() => undefined}
          isGlobalOrg={true}
          currency="JPY"
        />,
        { locale: 'en', currency: 'JPY' },
      );
      expect(jpyHtml).toContain('500,000');
      expect(jpyHtml).toContain('450,000');
      expect(jpyHtml).not.toContain('VND');

      cache.current.setQueryData(['hr', 'payroll', 'lines', 'payslip', { lineId: LINE_USD }], makeGlobalPayslip('USD'));
      const adminPayslipHtml = renderUi(
        <Payslip lineId={LINE_USD} onClose={() => undefined} currency="USD" isGlobal={true} />,
        { locale: 'en', currency: 'USD' },
      );
      expect(adminPayslipHtml).toContain('data-testid="hr-payslip-pdf-download"');
      expect(adminPayslipHtml).toContain('$4,500.00');
      expect(adminPayslipHtml).not.toContain('VND');

      const explained = buildDeterministicPayslipExplanation(
        makeGlobalPayslip('USD'),
        (v, c) => formatHrMoney(v, { currency: c ?? 'USD', locale: 'en' }),
        ((key: string, vals?: Record<string, string>) =>
          `${key}:${JSON.stringify(vals ?? {})}`) as unknown as Parameters<
          typeof buildDeterministicPayslipExplanation
        >[2],
        { currency: 'USD', isGlobal: true },
      );
      expect(explained).toContain('payslips.explainSummaryGlobal');
      expect(explained).toContain('$4,500.00');
    });
  });

  describe('6. Country-neutral holiday empty state on HR Calendar/Holidays', () => {
    it('shows explicit Global Mode holiday note and empty state without VN defaults', () => {
      cache.current.setQueryData(['hr', 'attendance', 'holidays', 'list', { year: 2026, legalEntityId: LE_ID }], {
        year: 2026,
        holidays: [],
        overrides: [],
      });
      const globalHtml = renderUi(
        <HrHolidayCalendarPanel legalEntityId={LE_ID} year={2026} isGlobalPack={true} />,
        { locale: 'en', currency: 'USD' },
      );
      expect(globalHtml).toContain('data-testid="hr-holiday-global-note"');
      expect(globalHtml).toContain('data-testid="hr-holiday-global-empty"');
      expect(globalHtml).toContain('managed per organization');

      const vnHtml = renderUi(
        <HrHolidayCalendarPanel legalEntityId={LE_ID} year={2026} isGlobalPack={false} />,
        { locale: 'vi', currency: 'VND' },
      );
      expect(vnHtml).not.toContain('data-testid="hr-holiday-global-note"');
    });
  });

  describe('7. VyTasksRail watch routing (global-payroll-draft-open & global-payroll-missing-payout-details)', () => {
    const labels: HrWatchLabels = {
      ownerName: 'Ly',
      title: (id) => enMessages.hrEmployees.actionFeed.items[id],
      count: (count) => `${count} items`,
      due: (date) => `Due ${date}`,
      noDue: 'No due date',
      sourceType: 'HR',
      openStep: 'Open Global Payroll',
    };

    it('maps both Global payroll watches to validated /hr/payroll?tab=global_close paths with zero PII/amounts', () => {
      const items: HrActionFeedItem[] = [
        {
          id: 'global-payroll-draft-open',
          category: 'global_payroll_draft_open',
          bucket: 'attention',
          count: 1,
          dueDate: null,
          daysRemaining: null,
          href: '/hr/payroll',
          tabHint: 'global_close',
          severity: 'warn',
        },
        {
          id: 'global-payroll-missing-payout-details',
          category: 'global_payroll_missing_payout_details',
          bucket: 'attention',
          count: 2,
          dueDate: null,
          daysRemaining: null,
          href: '/hr/employees',
          severity: 'warn',
        },
      ];

      expect(hrWatchStatus(items[0]!)).toBe('readyForReview');
      expect(hrWatchStatus(items[1]!)).toBe('needsInput');
      expect(hrWatchHref(items[0]!)).toBe('/hr/payroll?tab=global_close');
      expect(hrWatchHref(items[1]!)).toBe('/hr/payroll?tab=global_close');
      expect(resolvePayrollTabParam('?tab=global_close')).toBe('payroll');

      // Unsafe href is still rejected
      expect(
        hrWatchHref({
          href: 'https://evil.example/hr/payroll',
          category: 'global_payroll_draft_open',
          tabHint: 'global_close',
        }),
      ).toBeNull();
      expect(safeHrHref('/hr/payroll?tab=global_close')).toBe('/hr/payroll?tab=global_close');

      const tasks = hrWatchesToTasks(items, labels);
      expect(tasks).toHaveLength(2);
      expect(tasks[0]).toMatchObject({
        id: `${HR_WATCH_ID_PREFIX}global-payroll-draft-open`,
        href: '/hr/payroll?tab=global_close',
        status: 'readyForReview',
        owner: 'Ly',
      });
      expect(tasks[1]).toMatchObject({
        id: `${HR_WATCH_ID_PREFIX}global-payroll-missing-payout-details`,
        href: '/hr/payroll?tab=global_close',
        status: 'needsInput',
        owner: 'Ly',
      });

      const railHtml = renderUi(
        <VyTasksRail filter="all" onFilterChange={() => undefined} tasks={tasks} onSelectTask={() => undefined} />,
        { locale: 'en', currency: 'USD' },
      );
      expect(railHtml).toContain('Open draft Global payroll runs');
      expect(railHtml).toContain('Employees missing bank payout details');
      expect(railHtml).toContain('data-testid="vy-rail-hr-watch"');
      expect(railHtml).not.toContain('VND');
    });
  });

  describe('8. i18n EN/VI parity, zero em/en dashes, and #1210 compliance', () => {
    it('maintains identical EN and VI keys for Stage 40 strings with zero em/en dashes or Ask Ly labels', () => {
      const keyPaths = (obj: Record<string, unknown>, prefix = ''): string[] =>
        Object.entries(obj)
          .flatMap(([k, v]) => {
            const next = prefix ? `${prefix}.${k}` : k;
            return v && typeof v === 'object' && !Array.isArray(v)
              ? keyPaths(v as Record<string, unknown>, next)
              : [next];
          })
          .sort();

      expect(keyPaths(enMessages.hrPayroll.globalDeductionRules)).toEqual(
        keyPaths(viMessages.hrPayroll.globalDeductionRules),
      );
      expect(keyPaths(enMessages.hrPayroll.globalClose)).toEqual(
        keyPaths(viMessages.hrPayroll.globalClose),
      );
      expect(keyPaths(enMessages.hrAttendance.holidayCalendar)).toEqual(
        keyPaths(viMessages.hrAttendance.holidayCalendar),
      );
      expect(keyPaths(enMessages.hrMy.payslips)).toEqual(keyPaths(viMessages.hrMy.payslips));

      const serialized = JSON.stringify([
        enMessages.hrPayroll.globalDeductionRules,
        viMessages.hrPayroll.globalDeductionRules,
        enMessages.hrPayroll.globalClose,
        viMessages.hrPayroll.globalClose,
        enMessages.hrAttendance.holidayCalendar,
        viMessages.hrAttendance.holidayCalendar,
      ]);
      expect(serialized).not.toMatch(/[\u2013\u2014]/);
      expect(serialized).not.toMatch(/Ask Ly|Hỏi Ly|chatbot|assistant|trợ lý/i);
    });
  });
});
