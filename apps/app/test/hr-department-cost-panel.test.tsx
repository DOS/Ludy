// SPDX-License-Identifier: AGPL-3.0-only
// SSR & i18n tests for HR Stage 14C Department Personnel Cost Summary Panel (#6973).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrDepartmentCostResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const exportMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(typeof initialState === 'function' ? (initialState as () => S)() : initialState);
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      onMutate?: (variables: unknown) => Promise<unknown> | unknown;
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null });
      }
      const slot = hookDriver.mutations[idx]!;
      return {
        isPending: slot.isPending,
        error: slot.error,
        variables: slot.variables,
        reset: () => {
          slot.isPending = false;
          slot.error = null;
          slot.variables = undefined;
        },
        mutate: (variables?: unknown) => {
          slot.isPending = true;
          slot.error = null;
          slot.variables = variables;
          slot.inFlight = (async () => {
            try {
              await options.onMutate?.(variables);
              const data = await options.mutationFn?.(variables);
              await options.onSuccess?.(data, variables);
              slot.isPending = false;
            } catch (err) {
              slot.error = err;
              slot.isPending = false;
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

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
        payroll: {
          departmentCostExport: exportMock,
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrDepartmentCostPanel, validateDepartmentCostRange } = await import(
  '../src/components/hr-department-cost-panel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000951';

function sampleSummary(over: Partial<HrDepartmentCostResult> = {}): HrDepartmentCostResult {
  return {
    legalEntityId: ENTITY_ID,
    fromMonth: '2026-09',
    toMonth: '2026-10',
    includeDraftRuns: false,
    includedRunStatuses: ['approved', 'paid', 'closed'],
    payrollRunCount: 2,
    draftRunIncludedCount: 0,
    warnings: ['Đã bỏ qua 1 kỳ lương đang soạn (nháp) trong khoảng tháng; chỉ tổng hợp kỳ đã duyệt/chi/khóa.'],
    departments: [
      {
        departmentId: '00000000-0000-7000-8000-000000000961',
        departmentCode: 'OPS',
        departmentName: 'Vận hành',
        employeeCount: 6,
        runLineCount: 12,
        baseAndWorkPay: '120000000',
        allowances: '8760000',
        overtimePay: '4500000',
        bonusesAndCommissions: '6000000',
        otherGrossPay: '0',
        grossPay: '139260000',
        employerSocialInsurance: '25800000',
        employerUnionFee: '2400000',
        employerCost: '167460000',
        approvedTripExpenses: '3500000',
        totalPersonnelCost: '170960000',
      },
      {
        departmentId: null,
        departmentCode: null,
        departmentName: 'Chưa phân phòng ban',
        employeeCount: 2,
        runLineCount: 4,
        baseAndWorkPay: '30000000',
        allowances: '0',
        overtimePay: '0',
        bonusesAndCommissions: '0',
        otherGrossPay: '0',
        grossPay: '30000000',
        employerSocialInsurance: '6450000',
        employerUnionFee: '600000',
        employerCost: '37050000',
        approvedTripExpenses: '0',
        totalPersonnelCost: '37050000',
      },
    ],
    accountAllocations: [
      {
        payFunction: 'production',
        accountCode: 'TT133: 154 / TT99: 622',
        accountLabel: 'Sản xuất trực tiếp',
        grossPay: '139260000',
        employerInsuranceAndUnion: '28200000',
        totalPersonnelCost: '167460000',
      },
      {
        payFunction: 'admin',
        accountCode: 'TT133: 6422 / TT99: 6421',
        accountLabel: 'Quản lý doanh nghiệp',
        grossPay: '30000000',
        employerInsuranceAndUnion: '7050000',
        totalPersonnelCost: '37050000',
      },
    ],
    totals: {
      departmentId: null,
      departmentCode: null,
      departmentName: 'Tổng cộng',
      employeeCount: 8,
      runLineCount: 16,
      baseAndWorkPay: '150000000',
      allowances: '8760000',
      overtimePay: '4500000',
      bonusesAndCommissions: '6000000',
      otherGrossPay: '0',
      grossPay: '169260000',
      employerSocialInsurance: '32250000',
      employerUnionFee: '3000000',
      employerCost: '204510000',
      approvedTripExpenses: '3500000',
      totalPersonnelCost: '208010000',
    },
    ...over,
  };
}

describe('HR Stage 14C Department Cost Panel UI & i18n (#6973)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    cache.current.clear();
    exportMock.mockReset();
  });

  it('has complete vi and en translations without em/en dashes', () => {
    const viKeys = Object.keys(viMessages.hrPayroll.departmentCost).sort();
    const enKeys = Object.keys(en.hrPayroll.departmentCost).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.commands.hr.payroll.department_cost.summary).toBeTruthy();
    expect(en.commands.hr.payroll.department_cost.summary).toBeTruthy();
    expect(viMessages.commands.hr.payroll.department_cost.export).toBeTruthy();
    expect(en.commands.hr.payroll.department_cost.export).toBeTruthy();

    const combined = `${JSON.stringify(viMessages.hrPayroll.departmentCost)} ${JSON.stringify(en.hrPayroll.departmentCost)} ${JSON.stringify(viMessages.hrPayroll.executive)} ${JSON.stringify(en.hrPayroll.executive)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);
    expect(Object.keys(viMessages.hrPayroll).sort()).toEqual(Object.keys(en.hrPayroll).sort());
    expect(Object.keys(viMessages.hrPayroll.executive).sort()).toEqual(Object.keys(en.hrPayroll.executive).sort());
    expect(viMessages.hrPayroll.departmentCost.exportDownloaded).toContain('{filename}');
    expect(en.hrPayroll.departmentCost.exportDownloaded).toContain('{filename}');
    expect(viMessages.hrPayroll.executive.exportDownloaded).toContain('{filename}');
    expect(en.hrPayroll.executive.exportDownloaded).toContain('{filename}');
    expect(viMessages.hrPayroll.bankFileDownloaded).toContain('{filename}');
    expect(en.hrPayroll.bankFileDownloaded).toContain('{filename}');
    expect(viMessages.hrPayroll.printPayslipNotice).toBeTruthy();
    expect(en.hrPayroll.printPayslipNotice).toBeTruthy();
  });

  it('validates month range rules (order and 12-month max span)', () => {
    expect(validateDepartmentCostRange('2026-01', '2026-12')).toBeNull();
    expect(validateDepartmentCostRange('2026-10', '2026-10')).toBeNull();
    expect(validateDepartmentCostRange('2026-10', '2026-09')).toBe('invalid_order');
    expect(validateDepartmentCostRange('2026-01', '2027-01')).toBe('max_span');
    expect(validateDepartmentCostRange('2026', '2026-02')).toBe('invalid_format');
  });

  it('renders KPI strip, month controls, warnings, department & TT133/TT99 tables, and accessible 44px export button in vi & en', () => {
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrDepartmentCostPanel summaryOverride={sampleSummary()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-department-cost-panel"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-from"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-to"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-include-drafts"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-export-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-warnings"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-kpis"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-table"');
    expect(htmlVi).toContain('data-testid="hr-dept-cost-fn-table"');
    expect(htmlVi).toContain('Vận hành');
    expect(htmlVi).toContain('TT133: 154 / TT99: 622');

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrDepartmentCostPanel summaryOverride={sampleSummary()} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlEn).toContain(en.hrPayroll.departmentCost.title);
    expect(htmlEn).toContain(en.hrPayroll.departmentCost.exportXlsx);
    expect(htmlEn).toContain(en.hrPayroll.departmentCost.unassignedDept);
    expect(htmlEn).toContain('Direct production');
  });

  it('renders empty state when there are no departments with costs and handles 403 scope visibility', () => {
    setActiveLocale('vi');
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrDepartmentCostPanel
            summaryOverride={sampleSummary({
              payrollRunCount: 0,
              warnings: [],
              departments: [],
              accountAllocations: [],
            })}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain(viMessages.hrPayroll.departmentCost.emptyTitle);

    const forbiddenErr = { status: 403, code: 'FORBIDDEN', message: 'Bạn không có quyền truy cập pháp nhân này' };
    const hiddenHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrDepartmentCostPanel entitiesOverride={[]} errorOverride={forbiddenErr} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(hiddenHtml).toBe('');

    const multiHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrDepartmentCostPanel
            entitiesOverride={[
              { id: ENTITY_ID, name: 'Công ty Mẹ' },
              { id: '00000000-0000-7000-8000-000000000952', name: 'Chi nhánh' },
            ]}
            selectedEntityOverride={ENTITY_ID}
            errorOverride={forbiddenErr}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(multiHtml).toContain('data-testid="hr-dept-cost-entity-select"');
    expect(multiHtml).toContain('data-testid="hr-dept-cost-error"');
  });

  it('renders role="status" Notice confirmation after successful XLSX export', async () => {
    exportMock.mockResolvedValueOnce({
      filename: 'chi-phi-phong-ban-2026-09-2026-10.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      base64: 'QQ==',
    });

    const fakeLink = { href: '', download: '', rel: '', click: vi.fn() };
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    let createUrlSpy: ReturnType<typeof vi.spyOn> | undefined;

    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrDepartmentCostPanel({ summaryOverride: sampleSummary(), entitiesOverride: [] });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    const findExportBtn = (node: ReactNode): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findExportBtn(item);
          if (hit) return hit;
        }
        return null;
      }
      if (isValidElement(node)) {
        const el = node as ReactElement<Record<string, unknown>>;
        if (el.props['data-testid'] === 'hr-dept-cost-export-btn') return el;
        return findExportBtn(el.props.children as ReactNode);
      }
      return null;
    };

    try {
      vi.stubGlobal('document', {
        documentElement: { lang: 'vi' },
        createElement: () => fakeLink,
        body: { appendChild: vi.fn(), removeChild: vi.fn() },
      });
      vi.stubGlobal('window', { setTimeout: vi.fn() });
      createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');

      setActiveLocale('vi');
      renderToStaticMarkup(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <Probe />
          </I18nProvider>
        </QueryClientProvider>,
      );

      const exportBtn = findExportBtn(capturedTree)!;
      (exportBtn.props.onClick as () => void)();
      await hookDriver.mutations[0]?.inFlight;

      const afterHtml = renderToStaticMarkup(
        <QueryClientProvider client={cache.current}>
          <I18nProvider>
            <Probe />
          </I18nProvider>
        </QueryClientProvider>,
      );
      expect(afterHtml).toContain('data-testid="hr-dept-cost-export-notice"');
      expect(afterHtml).toContain('role="status"');
      expect(afterHtml).toContain('chi-phi-phong-ban-2026-09-2026-10.xlsx');
    } finally {
      createUrlSpy?.mockRestore();
      vi.unstubAllGlobals();
      if (prevDocument === undefined) {
        Reflect.deleteProperty(globalThis, 'document');
      } else {
        vi.stubGlobal('document', prevDocument);
      }
      if (prevWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        vi.stubGlobal('window', prevWindow);
      }
    }
  });
});
