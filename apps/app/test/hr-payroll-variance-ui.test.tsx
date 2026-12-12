// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and i18n tests for HR Stage 20 Payroll Variance Workbench Panel (#8137).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_PAYROLL_VARIANCE_REASONS,
  type HrPayrollVarianceView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  lastVarianceInput: null as unknown,
}));
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] =
          typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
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
          return (opts?: { input?: unknown }) => {
            if (path.join('.') === 'hr.payroll.runs.variance') {
              cache.lastVarianceInput = opts?.input ?? null;
            }
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: () => Promise.reject(new Error('not fetched')),
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: {},
    errorMessage: (e: unknown) => String(e),
    orpc: node([]),
    queryClient: cache.current,
  };
});

const { HrPayrollVariancePanel } = await import('../src/components/hr-payroll-variance-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000901';
const RUN_ID = '00000000-0000-7000-8000-000000000902';
const BASELINE_ID = '00000000-0000-7000-8000-000000000903';
const OLDER_BASELINE_ID = '00000000-0000-7000-8000-000000000904';
const DEPT_SALES_ID = '00000000-0000-7000-8000-000000000905';

function sampleVariance(over: Partial<HrPayrollVarianceView> = {}): HrPayrollVarianceView {
  return {
    run: {
      id: RUN_ID,
      month: '2026-03',
      status: 'draft',
      legalEntityId: ENTITY_ID,
      workingDays: '26',
    },
    baselineRun: {
      id: BASELINE_ID,
      month: '2026-02',
      status: 'approved',
      workingDays: '24',
    },
    availableBaselines: [
      { id: BASELINE_ID, month: '2026-02', status: 'approved' },
      { id: OLDER_BASELINE_ID, month: '2026-01', status: 'closed' },
    ],
    totals: {
      gross: { current: '68000000', baseline: '60000000', deltaAmount: '8000000', deltaPercent: '13.3' },
      net: { current: '59000000', baseline: '52000000', deltaAmount: '7000000', deltaPercent: '13.5' },
      employerCost: { current: '82000000', baseline: '73000000', deltaAmount: '9000000', deltaPercent: '12.3' },
      employeeInsurance: { current: '6300000', baseline: '6000000', deltaAmount: '300000', deltaPercent: '5.0' },
      pit: { current: '2700000', baseline: '2000000', deltaAmount: '700000', deltaPercent: '35.0' },
    },
    headcount: {
      current: 4,
      baseline: 3,
      joiners: 1,
      leavers: 0,
      unchanged: 1,
      flaggedCount: 3,
    },
    departments: [
      {
        departmentId: DEPT_SALES_ID,
        departmentName: 'Kinh doanh',
        headcountCurrent: 2,
        headcountBaseline: 2,
        currentNet: '35000000',
        baselineNet: '28000000',
        deltaNet: '7000000',
        deltaPercent: '25.0',
      },
      {
        departmentId: null,
        departmentName: null,
        headcountCurrent: 2,
        headcountBaseline: 1,
        currentNet: '24000000',
        baselineNet: '24000000',
        deltaNet: '0',
        deltaPercent: '0.0',
      },
    ],
    rows: [
      {
        employeeId: '00000000-0000-7000-8000-000000000911',
        employeeCode: 'NV-00000911',
        employeeName: 'Trần Văn An',
        departmentId: DEPT_SALES_ID,
        departmentName: 'Kinh doanh',
        currentGross: '25000000',
        baselineGross: '18000000',
        deltaGross: '7000000',
        currentNet: '21500000',
        baselineNet: '15800000',
        deltaNet: '5700000',
        deltaPercent: '36.1',
        currentEmployerCost: '29500000',
        baselineEmployerCost: '21800000',
        deltaEmployerCost: '7700000',
        componentDeltas: {
          baseWage: '5000000',
          allowances: '0',
          overtimeAndNight: '0',
          bonusAndRetro: '2000000',
          leaveAndBhxhReduction: '0',
          pitAndInsurance: '1300000',
          deductionsAndAdvance: '0',
        },
        reasons: ['base_wage_change', 'bonus_or_retro', 'net_jump_over_20pct'],
      },
    ],
    totalRowCount: 1,
    truncated: false,
    ...over,
  };
}

function renderPanel(node: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return null;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    return findElement(el.props.children as ReactNode, predicate);
  }
  return null;
}

function renderTree(props: { runId: string; dataOverride?: HrPayrollVarianceView; errorOverride?: unknown }): ReactElement {
  const captured = { tree: null as ReactElement | null };
  function Probe() {
    hookDriver.inTargetComponent = true;
    hookDriver.stateCursor = 0;
    try {
      const rendered = HrPayrollVariancePanel(props) as ReactElement;
      captured.tree = rendered;
      return rendered;
    } finally {
      hookDriver.inTargetComponent = false;
    }
  }
  renderPanel(<Probe />);
  if (!captured.tree) throw new Error('Expected HrPayrollVariancePanel to render');
  return captured.tree;
}

describe('HrPayrollVariancePanel UI (#8137)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    cache.lastVarianceInput = null;
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
  });

  it('renders KPI strip, department chips, component deltas, and reasons in vi and en', () => {
    const viHtml = renderPanel(<HrPayrollVariancePanel runId={RUN_ID} dataOverride={sampleVariance()} />);
    expect(viHtml).toContain('hr-variance-panel');
    expect(viHtml).toContain('hr-variance-kpi-strip');
    expect(viHtml).toContain('hr-variance-departments');
    expect(viHtml).toContain('hr-variance-table');
    expect(viHtml).toContain('Trần Văn An');
    expect(viHtml).toContain('NV-00000911');
    expect(viHtml).toContain('Kinh doanh');
    expect(viHtml).toContain('Đổi lương cơ bản');
    expect(viHtml).toContain('Net đổi &gt; 20%');
    expect(viHtml).toContain('+36.1%');

    setActiveLocale('en');
    const enHtml = renderPanel(<HrPayrollVariancePanel runId={RUN_ID} dataOverride={sampleVariance()} />);
    expect(enHtml).toContain('Month-over-month payroll variance');
    expect(enHtml).toContain('Base wage change');
    expect(enHtml).toContain('Net &gt; 20%');
  });

  it('renders zero-baseline empty state, truncated notice, and error state cleanly', () => {
    const zeroHtml = renderPanel(
      <HrPayrollVariancePanel
        runId={RUN_ID}
        dataOverride={sampleVariance({
          baselineRun: null,
          availableBaselines: [],
          rows: [],
          totalRowCount: 0,
        })}
      />,
    );
    expect(zeroHtml).toContain('hr-variance-no-baseline');
    expect(zeroHtml).toContain('Chưa có kỳ lương trước để đối chiếu');
    expect(zeroHtml).not.toContain('hr-variance-table');

    const truncatedHtml = renderPanel(
      <HrPayrollVariancePanel
        runId={RUN_ID}
        dataOverride={sampleVariance({ totalRowCount: 250, truncated: true })}
      />,
    );
    expect(truncatedHtml).toContain('hr-variance-truncated');
    expect(truncatedHtml).toContain('1 / 250');

    const errHtml = renderPanel(
      <HrPayrollVariancePanel runId={RUN_ID} errorOverride={new Error('Boom variance')} />,
    );
    expect(errHtml).toContain('Boom variance');
    expect(errHtml).toContain('hr-variance-retry');
    expect(errHtml).toContain('role="region"');
    expect(errHtml).toContain('aria-labelledby="hr-variance-heading"');
  });

  it('updates baselineRunId, departmentId, reason, and >20% filter state on user interaction', () => {
    const data = sampleVariance();
    let tree = renderTree({ runId: RUN_ID, dataOverride: data });

    // Switch baseline run
    const baselineSelect = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hr-variance-baseline-select',
    )!;
    (baselineSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: OLDER_BASELINE_ID },
    });

    // Switch department filter via chip click
    const deptChip = findElement(
      tree,
      (el) => el.props['data-testid'] === `hr-variance-dept-chip-${DEPT_SALES_ID}`,
    )!;
    (deptChip.props.onClick as () => void)();

    // Switch reason filter
    const reasonSelect = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hr-variance-reason-select',
    )!;
    (reasonSelect.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'overtime_change' },
    });

    // Toggle |Δ Net| > 20%
    const over20Btn = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hr-variance-over20-toggle',
    )!;
    (over20Btn.props.onClick as () => void)();

    // Render live (without dataOverride) so orpc.hr.payroll.runs.variance receives the updated query input
    renderTree({ runId: RUN_ID });
    expect(cache.lastVarianceInput).toEqual({
      runId: RUN_ID,
      baselineRunId: OLDER_BASELINE_ID,
      departmentId: DEPT_SALES_ID,
      reason: 'overtime_change',
      minNetDeltaPercent: '20.1',
    });

    // Re-render with dataOverride to verify clear filters resets all filters
    tree = renderTree({ runId: RUN_ID, dataOverride: data });
    const clearBtn = findElement(
      tree,
      (el) => el.props['data-testid'] === 'hr-variance-clear-filters',
    )!;
    expect(clearBtn).not.toBeNull();
    (clearBtn.props.onClick as () => void)();

    renderTree({ runId: RUN_ID });
    expect(cache.lastVarianceInput).toEqual({
      runId: RUN_ID,
      baselineRunId: OLDER_BASELINE_ID,
    });
  });

  it('keeps vi/en i18n parity for all variance reasons and keys', () => {
    const viVar = viMessages.hrPayroll.variance;
    const enVar = en.hrPayroll.variance;
    expect(Object.keys(viVar).sort()).toEqual(Object.keys(enVar).sort());
    for (const reason of HR_PAYROLL_VARIANCE_REASONS) {
      expect(viVar.reasons[reason]).toBeTruthy();
      expect(enVar.reasons[reason]).toBeTruthy();
    }
  });
});
