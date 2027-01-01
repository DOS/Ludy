// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type HrLeaveRequestView,
  type HrPayslip,
  type HrSelfLeaveBalanceResult,
  type HrSelfPayslipSummary,
  type HrSelfProfile,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, to, params, search, ...rest }: Record<string, unknown>) => {
    const p = (params ?? {}) as Record<string, string>;
    const base = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => p[k] ?? '');
    const s = search && typeof search === 'object' ? new URLSearchParams(search as Record<string, string>).toString() : '';
    return <a href={s ? `${base}?${s}` : base} {...rest}>{children as never}</a>;
  },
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
    client: {},
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const {
  HrSelfServicePage,
  SelfPayslipDetail,
  buildDeterministicPayslipExplanation,
  computeSelfLeaveSpanMetrics,
  isValidSelfLeaveDays,
} = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { formatMoney } = await import('../src/lib/format.ts');

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

const EMP_ID = '00000000-0000-7000-8000-000000000501';
const OTHER_EMP_ID = '00000000-0000-7000-8000-000000000502';
const LE_ID = '00000000-0000-7000-8000-000000000503';
const DEPT_ID = '00000000-0000-7000-8000-000000000504';
const REQ_SELF_ID = '00000000-0000-7000-8000-000000000505';
const REQ_TEAM_ID = '00000000-0000-7000-8000-000000000506';
const LINE_ID = '00000000-0000-7000-8000-000000000507';
const RUN_ID = '00000000-0000-7000-8000-000000000508';

describe('HR self-service portal UI (#4300)', () => {
  beforeEach(() => cache.current.clear());

  it('validates self leave days and renders unlinked state cleanly', () => {
    expect(isValidSelfLeaveDays('annual_leave', '1.5')).toBe(true);
    expect(isValidSelfLeaveDays('annual_leave', '0')).toBe(false);
    expect(isValidSelfLeaveDays('unpaid_leave', '1.25')).toBe(false);
    expect(isValidSelfLeaveDays('unpaid_leave', '1.5')).toBe(true);

    const unlinked: HrSelfProfile = {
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
    cache.current.setQueryData(['hr', 'self', 'profile', 'get', {}], unlinked);

    const html = wrap(<HrSelfServicePage />, 'vi');
    expect(html).toContain('data-testid="hr-my-unlinked"');
    expect(html).not.toContain('data-testid="hr-my-leave-form"');
    expect(html).not.toContain('data-testid="hr-my-payslips"');

    const htmlEn = wrap(<HrSelfServicePage />, 'en');
    expect(htmlEn).toContain(enMessages.hrMy.unlinkedTitle);
  });

  it('renders linked employee profile, balance, requests, L1 team queue, approved payslips, and deterministic explanation', () => {
    const profile: HrSelfProfile = {
      linked: true,
      employeeId: EMP_ID,
      displayName: 'Nguyễn Văn Tự Phục Vụ',
      legalEntityId: LE_ID,
      legalEntityName: 'Công ty TNHH Ludy',
      departmentId: DEPT_ID,
      departmentName: 'Kỹ thuật',
      departmentManagerName: 'Trần Quản Lý',
      jobTitle: 'Kỹ sư phần mềm',
      status: 'active',
      hireDate: '2025-01-15',
      endedOn: null,
      managesDepartmentCount: 1,
      managedDepartments: [{ id: DEPT_ID, legalEntityId: LE_ID, name: 'Kỹ thuật', code: 'ENG' }],
    };
    const year = vietnamToday().slice(0, 4);
    const balance: HrSelfLeaveBalanceResult = {
      linked: true,
      employeeId: EMP_ID,
      year,
      category: 'standard',
      hireDate: '2025-01-15',
      endedOn: null,
      entries: [],
      balance: {
        year,
        eligibleMonths: 12,
        entitlementDays: '12',
        seniorityYears: 0,
        seniorityDays: '0',
        totalEntitlementDays: '12',
        openingDays: '0',
        takenAnnualDays: '2',
        signedBalanceDays: '10',
        remainingAnnualDays: '10',
        exceededAnnualDays: '0',
        personalPaidDays: '0',
        unpaidDaysByMonth: {},
        sicknessBhxhDays: '0',
        maternityBhxhDays: '0',
        sicknessBhxhDaysByMonth: {},
        maternityBhxhDaysByMonth: {},
        rulesUsed: [],
      },
    };
    const selfReq: HrLeaveRequestView = {
      id: REQ_SELF_ID,
      legalEntityId: LE_ID,
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Văn Tự Phục Vụ',
      departmentId: DEPT_ID,
      departmentName: 'Kỹ thuật',
      month: '2026-11',
      startOn: '2026-11-18',
      endOn: '2026-11-19',
      kind: 'annual_leave',
      days: '2.00',
      status: 'pending_final',
      reason: 'Nghỉ phép gia đình',
      decisionNote: null,
      l1ApproverUserId: null,
      l1ApproverName: null,
      l1ActedAt: null,
      finalActedBy: null,
      finalActedByName: null,
      finalActedAt: null,
      payrollLeaveEntryId: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    const teamReq: HrLeaveRequestView = {
      ...selfReq,
      id: REQ_TEAM_ID,
      employeeId: OTHER_EMP_ID,
      employeeName: 'Lê Thị Nhân Viên',
      status: 'pending_l1',
      reason: 'Việc riêng',
    };
    const payslips: HrSelfPayslipSummary[] = [
      {
        lineId: LINE_ID,
        runId: RUN_ID,
        month: '2026-10',
        status: 'approved',
        gross: '20000000.00',
        net: '17500000.00',
        approvedAt: '2026-11-01T00:00:00.000Z',
      },
    ];

    cache.current.setQueryData(['hr', 'self', 'profile', 'get', {}], profile);
    cache.current.setQueryData(['hr', 'self', 'leave', 'balance', { year }], balance);
    cache.current.setQueryData(['hr', 'self', 'leave', 'requests', { scope: 'all' }], [selfReq, teamReq]);
    cache.current.setQueryData(['hr', 'self', 'payslips', 'list', { limit: 24 }], payslips);

    const html = wrap(<HrSelfServicePage />, 'vi');
    expect(html).toContain('Nguyễn Văn Tự Phục Vụ');
    expect(html).toContain('data-testid="hr-my-tabs"');
    expect(html).toContain('data-testid="hr-my-stat-strip"');

    const htmlAttendance = wrap(<HrSelfServicePage initialTab="attendance" />, 'vi');
    expect(htmlAttendance).toContain('data-testid="hr-my-remaining-days"');
    expect(htmlAttendance).toContain('data-testid="hr-my-leave-form"');
    expect(htmlAttendance).toContain('data-testid="hr-my-request-row"');
    expect(htmlAttendance).toContain('data-testid="hr-my-cancel"');
    expect(htmlAttendance).toContain('data-testid="hr-my-team-queue"');
    expect(htmlAttendance).toContain('Lê Thị Nhân Viên');
    expect(htmlAttendance).toContain('data-testid="hr-my-l1-approve"');

    const htmlPay = wrap(<HrSelfServicePage initialTab="pay" />, 'vi');
    expect(htmlPay).toContain('data-testid="hr-my-payslip-row"');
    expect(htmlPay).toContain('2026-10');

    const payslip: HrPayslip = {
      lineId: LINE_ID,
      runId: RUN_ID,
      month: '2026-10',
      status: 'approved',
      employerName: 'Công ty TNHH Ludy',
      employeeName: 'Nguyễn Văn Tự Phục Vụ',
      figures: {
        gross: '20000000',
        employeeInsurance: '2100000',
        employerInsurance: '4300000',
        unionFee: '200000',
        taxableIncome: '17900000',
        pit: '400000',
        net: '17500000',
        employerCost: '24500000',
      },
      breakdown: {
        pay: {
          baseWage: '18000000',
          allowances: [{ code: 'meal', label: 'Phụ cấp ăn trưa', paid: '1000000', taxable: '0' }],
          overtime: [],
          nightWork: null,
          bonus: '1000000',
        },
        insurance: { base: '18000000', funds: [] },
        deductions: { advance: '0', damage: '0', other: '0' },
      },
      inputs: {},
    };
    const explanation = buildDeterministicPayslipExplanation(
      payslip,
      (v, c) => formatMoney(v, 'vi', c),
      ((key: string, params?: Record<string, unknown>) => {
        const parts = key.split('.');
        let cur: unknown = viMessages.hrMy;
        for (const p of parts) cur = (cur as Record<string, unknown>)[p];
        let text = String(cur);
        if (params) {
          for (const [k, val] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(val));
        }
        return text;
      }) as never,
    );
    expect(explanation).toContain('2026-10');
    expect(explanation).toContain('20.000.000');
    expect(explanation).toContain('17.500.000');

    cache.current.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_ID }], payslip);
    const detailVi = wrap(<SelfPayslipDetail lineId={LINE_ID} onClose={() => {}} />, 'vi');
    expect(detailVi).toContain('data-testid="hr-my-payslip-detail"');
    expect(detailVi).toContain('data-slot="table"');
    expect(detailVi).toMatch(/<button[^>]*aria-expanded="false"[^>]*data-testid="hr-my-payslip-explain"/);
    expect(detailVi).toContain('data-slot="table-header"');
    expect(detailVi).toMatch(new RegExp(`<th[^>]*scope="col"[^>]*>${viMessages.hrMy.payslips.itemCol}</th>`));
    expect(detailVi).toMatch(new RegExp(`<th[^>]*text-right[^>]*scope="col"[^>]*>${viMessages.hrMy.payslips.amountCol}</th>`));
    expect(detailVi).not.toContain('data-testid="hr-my-payslip-explanation"');

    const detailEn = wrap(<SelfPayslipDetail lineId={LINE_ID} onClose={() => {}} initialExplained />, 'en');
    expect(detailEn).toMatch(/<button[^>]*aria-expanded="true"[^>]*data-testid="hr-my-payslip-explain"/);
    expect(detailEn).toContain('data-slot="table-header"');
    expect(detailEn).toMatch(new RegExp(`<th[^>]*scope="col"[^>]*>${enMessages.hrMy.payslips.itemCol}</th>`));
    expect(detailEn).toMatch(new RegExp(`<th[^>]*text-right[^>]*scope="col"[^>]*>${enMessages.hrMy.payslips.amountCol}</th>`));
    expect(detailEn).toContain('data-testid="hr-my-payslip-explanation"');
    expect(detailEn).not.toContain('non-taxable business trip reimbursement');
  });

  it('mentions non-taxable expenseReimbursement explicitly in deterministic payslip explanation when > 0 (#5734)', () => {
    const makeTranslator = (bundle: Record<string, unknown>) =>
      ((key: string, params?: Record<string, unknown>) => {
        const parts = key.split('.');
        let cur: unknown = bundle;
        for (const p of parts) cur = (cur as Record<string, unknown>)[p];
        let text = String(cur);
        if (params) {
          for (const [k, val] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(val));
        }
        return text;
      }) as never;

    const payslipWithReimbursement: HrPayslip = {
      lineId: LINE_ID,
      runId: '00000000-0000-7000-8000-000000000009',
      month: '2026-10',
      status: 'approved',
      employerName: 'Công ty Mẫu Ludy',
      employeeName: 'Trần Thị Mai',
      figures: {
        gross: '20000000',
        employeeInsurance: '2100000',
        employerInsurance: '4300000',
        unionFee: '200000',
        taxableIncome: '17900000',
        pit: '400000',
        net: '20000000',
        employerCost: '24500000',
      },
      breakdown: {
        pay: {
          baseWage: '18000000',
          allowances: [{ code: 'meal', label: 'Phụ cấp ăn trưa', paid: '1000000', taxable: '0' }],
          overtime: [],
          nightWork: null,
          bonus: '1000000',
          expenseReimbursement: '3000000',
        },
        insurance: { base: '18000000', funds: [] },
        deductions: { advance: '500000', damage: '0', other: '0' },
      },
      inputs: { expenseReimbursement: '3000000', advance: '500000' },
    };

    const viText = buildDeterministicPayslipExplanation(
      payslipWithReimbursement,
      (v, c) => formatMoney(v, 'vi', c),
      makeTranslator(viMessages.hrMy),
    );
    expect(viText).toContain('cộng hoàn chi công tác không chịu thuế');
    expect(viText).toContain('3.000.000');
    expect(viText).toContain('500.000');

    const enText = buildDeterministicPayslipExplanation(
      payslipWithReimbursement,
      (v, c) => formatMoney(v, 'en', c),
      makeTranslator(enMessages.hrMy),
    );
    expect(enText).toContain('plus non-taxable business trip reimbursement');
    expect(enText).toContain('3,000,000');

    // Fallback when breakdown omits pay.expenseReimbursement and inputs.expenseReimbursement is set
    const fallbackPayslip: HrPayslip = {
      ...payslipWithReimbursement,
      breakdown: {
        ...(payslipWithReimbursement.breakdown as Record<string, unknown>),
        pay: {
          baseWage: '18000000',
          allowances: [],
          overtime: [],
          nightWork: null,
          bonus: '2000000',
        },
      },
      inputs: { expenseReimbursement: '1250000' },
    };
    const fallbackEn = buildDeterministicPayslipExplanation(
      fallbackPayslip,
      (v, c) => formatMoney(v, 'en', c),
      makeTranslator(enMessages.hrMy),
    );
    expect(fallbackEn).toContain('1,250,000');

    // SSR rendering in SelfPayslipDetail works 100% deterministically with AI off
    cache.current.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_ID }], payslipWithReimbursement);
    const ssrVi = wrap(<SelfPayslipDetail lineId={LINE_ID} onClose={() => {}} initialExplained />, 'vi');
    expect(ssrVi).toContain('data-testid="hr-my-payslip-expense-reimbursement"');
    expect(ssrVi).toContain('data-testid="hr-my-payslip-explanation"');
    expect(ssrVi).toContain('cộng hoàn chi công tác không chịu thuế');
    expect(ssrVi).toContain('3.000.000');
  });

  it('computes leave span workdays without Vietnam defaults for global orgs and holds prefill until org pack loads (#11624)', () => {
    // 2026-04-28 (Tue), 2026-04-29 (Wed), 2026-04-30 (Thu, VN Reunification Day).
    expect(computeSelfLeaveSpanMetrics('2026-04-28', '2026-04-30', undefined, true, false)).toBeNull();
    expect(computeSelfLeaveSpanMetrics('2026-04-28', '2026-04-30', undefined, true, true)?.workdays).toBe(3);
    expect(computeSelfLeaveSpanMetrics('2026-04-28', '2026-04-30', undefined, false, true)?.workdays).toBe(2);
  });
});
