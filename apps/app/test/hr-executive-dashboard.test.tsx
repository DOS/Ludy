// SPDX-License-Identifier: AGPL-3.0-only
// SSR & i18n tests for HR Stage 7C Executive Dashboard component (#5380).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrExecutiveDashboardResult, HrExecutiveDigestResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: {
      hr: {
        executive: {
          exportFile: vi.fn(),
          digest: vi.fn(),
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrExecutiveDashboard, nextTrendTab } = await import('../src/components/hr-executive-dashboard.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000901';

function sampleDashboard(): HrExecutiveDashboardResult {
  return {
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Công ty Mẫu Việt Nam',
    asOfMonth: '2026-10',
    windowMonths: 6,
    months: ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10'],
    llmCost: 0,
    kpis: {
      activeHeadcount: 14,
      startHeadcount: 13,
      newHiresCount: 2,
      leaversCount: 1,
      turnoverRatePct: '7.4',
      latestPayrollMonth: '2026-10',
      latestPayrollStatus: 'approved',
      payrollGrossTotal: '210000000',
      payrollNetTotal: '182000000',
      payrollEmployerCostTotal: '255150000',
      remainingLeaveDaysTotal: '42',
      leaveLiabilityAmount: '24230769',
      leaveLiabilityEmployees: 14,
    },
    departments: [
      {
        departmentId: '00000000-0000-7000-8000-000000000911',
        departmentCode: 'OPS',
        departmentName: 'Vận hành',
        activeHeadcount: 10,
        latestGross: '150000000',
        latestNet: '130000000',
        latestEmployerCost: '182250000',
        windowGross: '900000000',
        windowEmployerCost: '1093500000',
        windowOvertimeHours: '32',
        windowLeavers: 1,
        windowNewHires: 2,
      },
      {
        departmentId: null,
        departmentCode: null,
        departmentName: 'Chưa phân phòng ban',
        activeHeadcount: 4,
        latestGross: '60000000',
        latestNet: '52000000',
        latestEmployerCost: '72900000',
        windowGross: '360000000',
        windowEmployerCost: '437400000',
        windowOvertimeHours: '0',
        windowLeavers: 0,
        windowNewHires: 0,
      },
    ],
    monthlyTotals: [
      {
        month: '2026-10',
        activeHeadcount: 14,
        newHires: 2,
        leavers: 1,
        turnoverRatePct: '7.4',
        payrollGross: '210000000',
        payrollNet: '182000000',
        payrollEmployerCost: '255150000',
        overtimeHours: '32',
        runStatus: 'approved',
      },
    ],
    trends: {
      payrollByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000911',
          departmentCode: 'OPS',
          departmentName: 'Vận hành',
          headcount: 10,
          gross: '150000000',
          net: '130000000',
          employerCost: '182250000',
          runStatus: 'approved',
        },
      ],
      overtimeByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000911',
          departmentCode: 'OPS',
          departmentName: 'Vận hành',
          overtimeHours: '32',
          requestCount: 4,
        },
      ],
      headcountByDepartment: [
        {
          month: '2026-10',
          departmentId: '00000000-0000-7000-8000-000000000911',
          departmentCode: 'OPS',
          departmentName: 'Vận hành',
          activeHeadcount: 10,
          newHires: 2,
          leavers: 1,
          turnoverRatePct: '10.5',
        },
      ],
    },
  };
}

function sampleDigest(): HrExecutiveDigestResult {
  return {
    legalEntityId: ENTITY_ID,
    asOfMonth: '2026-10',
    windowMonths: 6,
    summary: 'Tháng 2026-10 có 14 nhân sự đang làm việc với chi phí doanh nghiệp 255.150.000 đồng.',
    highlights: [
      'Phòng Vận hành chiếm chi phí doanh nghiệp 1.093.500.000 đồng trong 6 tháng.',
      'Tổng giờ làm thêm đã duyệt là 32 giờ.',
      'Nghĩa vụ phép năm còn lại 42 ngày (24.230.769 đồng).',
    ],
    ai: { ok: false, reason: 'off' },
  };
}

describe('HR Stage 7C Executive Dashboard UI & i18n (#5380)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('has complete vi and en translations without em dashes or assistant wording', () => {
    expect(viMessages.hrPayroll.executive.title).toBeTruthy();
    expect(en.hrPayroll.executive.title).toBeTruthy();
    expect(viMessages.aiMeter.features.hr_executive_digest).toBeTruthy();
    expect(en.aiMeter.features.hr_executive_digest).toBeTruthy();
    expect(viMessages.commands.hr.executive.dashboard).toBeTruthy();
    expect(en.commands.hr.executive.dashboard).toBeTruthy();
    expect(viMessages.hrPayroll.executive.kpiPayrollDraftBadge).toBeTruthy();
    expect(en.hrPayroll.executive.kpiPayrollDraftBadge).toBeTruthy();
    expect(viMessages.hrPayroll.executive.selectLegalEntity).toBeTruthy();
    expect(en.hrPayroll.executive.selectLegalEntity).toBeTruthy();
    const combined = `${JSON.stringify(viMessages.hrPayroll.executive)} ${JSON.stringify(en.hrPayroll.executive)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders 4 KPI cards, 6/12m controls, export buttons, 3 trend tabs, mobile 44px targets, and Ly digest in vi & en', () => {
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrExecutiveDashboard dashboardOverride={sampleDashboard()} digestOverride={sampleDigest()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-executive-dashboard"');
    expect(htmlVi).toContain('data-testid="hr-exec-kpi-headcount"');
    expect(htmlVi).toContain('data-testid="hr-exec-kpi-turnover"');
    expect(htmlVi).toContain('data-testid="hr-exec-kpi-payroll"');
    expect(htmlVi).not.toContain('data-testid="hr-exec-kpi-payroll-draft"');
    expect(htmlVi).toContain('data-testid="hr-exec-kpi-leave"');
    expect(htmlVi).toContain('data-testid="hr-exec-export-xlsx"');
    expect(htmlVi).toContain('data-testid="hr-exec-export-pdf"');
    expect(htmlVi).toContain('data-testid="hr-exec-digest-card"');
    expect(htmlVi).toContain('data-testid="hr-exec-digest-live"');
    expect(htmlVi).toContain('aria-live="polite"');
    expect(htmlVi).toContain('aria-pressed="true"');
    expect(htmlVi).toContain('aria-pressed="false"');
    expect(htmlVi).toContain('aria-controls="hr-exec-tabpanel-payroll"');
    expect(htmlVi).toContain('aria-controls="hr-exec-tabpanel-overtime"');
    expect(htmlVi).toContain('aria-controls="hr-exec-tabpanel-headcount"');
    expect(htmlVi).toContain('id="hr-exec-tabpanel-payroll"');
    expect(htmlVi).toContain('id="hr-exec-tabpanel-overtime"');
    expect(htmlVi).toContain('id="hr-exec-tabpanel-headcount"');
    expect(htmlVi).toContain('role="tabpanel"');
    expect(htmlVi).toContain('aria-labelledby="hr-exec-tab-payroll"');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).toContain('Vận hành');

    setActiveLocale('en');
    const draftDashboard: HrExecutiveDashboardResult = {
      ...sampleDashboard(),
      kpis: { ...sampleDashboard().kpis, latestPayrollStatus: 'draft' },
    };
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrExecutiveDashboard dashboardOverride={draftDashboard} digestOverride={sampleDigest()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlEn).toContain('Payroll Executive Dashboard');
    expect(htmlEn).toContain(en.hrPayroll.executive.kpiHeadcount);
    expect(htmlEn).toContain(en.hrPayroll.executive.kpiLeaveLiability);
    expect(htmlEn).toContain('data-testid="hr-exec-kpi-payroll-draft"');
    expect(htmlEn).toContain(en.hrPayroll.executive.kpiPayrollDraftBadge);
  });

  it('cycles trend tabs via ArrowRight, ArrowLeft, Home, and End keys', () => {
    expect(nextTrendTab('payroll', 'ArrowRight')).toBe('overtime');
    expect(nextTrendTab('overtime', 'ArrowRight')).toBe('headcount');
    expect(nextTrendTab('headcount', 'ArrowRight')).toBe('payroll');
    expect(nextTrendTab('payroll', 'ArrowLeft')).toBe('headcount');
    expect(nextTrendTab('headcount', 'ArrowLeft')).toBe('overtime');
    expect(nextTrendTab('overtime', 'Home')).toBe('payroll');
    expect(nextTrendTab('payroll', 'End')).toBe('headcount');
    expect(nextTrendTab('payroll', 'Enter')).toBeNull();
  });

  it('keeps legal entity selector accessible on 403 out-of-scope errors while hiding single-entity unauthorized view', () => {
    setActiveLocale('vi');
    const forbiddenErr = { status: 403, code: 'FORBIDDEN', message: 'Bạn không có quyền truy cập pháp nhân này' };
    const multiEntities = [
      { id: ENTITY_ID, name: 'Công ty Mẹ' },
      { id: '00000000-0000-7000-8000-000000000902', name: 'Chi nhánh Miền Nam' },
    ];

    const recoverableHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrExecutiveDashboard
            entitiesOverride={multiEntities}
            selectedEntityOverride={ENTITY_ID}
            errorOverride={forbiddenErr}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(recoverableHtml).toContain('data-testid="hr-exec-entity-select"');
    expect(recoverableHtml).toContain('data-testid="hr-exec-error"');
    expect(recoverableHtml).toContain('Chi nhánh Miền Nam');

    const hiddenHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrExecutiveDashboard entitiesOverride={[]} errorOverride={forbiddenErr} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(hiddenHtml).toBe('');
  });
});
