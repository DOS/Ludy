// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and VI/EN i18n parity tests for Stage 26 S26-1 BHXH C12-TS Fund-by-Fund Reconciliation (#8608).
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPayrollBhxhReconcileExplainResult,
  HrPayrollBhxhReconcileResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  lastReadInput: null as unknown,
  lastExplainInput: null as unknown,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({
      children,
      to,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      className?: string;
      'data-testid'?: string;
    }) => (
      <a href={typeof to === 'string' ? to : '#'} className={className} data-testid={testId}>
        {children}
      </a>
    ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const api = {
    legalEntities: {
      list: () =>
        Promise.resolve([
          { id: '00000000-0000-7000-8000-000000000101', name: 'Công ty Mẫu', isDefault: true },
        ]),
    },
    hr: {
      payroll: {
        bhxhReconcile: {
          read: (input: unknown) => {
            cache.lastReadInput = input;
            return Promise.resolve(sampleData());
          },
          explain: (input: unknown) => {
            cache.lastExplainInput = input;
            return Promise.resolve(sampleExplain());
          },
        },
      },
    },
  };
  return {
    client: api,
    clientForOrg: () => api,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    queryClient: cache.current,
  };
});

const { HrBhxhFundReconcilePanel } = await import(
  '../src/components/hr-bhxh-fund-reconcile-panel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000101';

function sampleData(): HrPayrollBhxhReconcileResult {
  return {
    month: '2026-03',
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Công ty Mẫu',
    regime: 'tt99',
    glAvailable: true,
    glWarning: null,
    approvedRunCount: 1,
    payrollEmployeeTotal: '4200000',
    payrollEmployerTotal: '8600000',
    payrollUnionFeeTotal: '800000',
    payrollTotalInsurance: '13600000',
    funds: [
      {
        fund: 'social',
        accountCode: '3383',
        payrollEmployee: '3200000',
        payrollEmployer: '7000000',
        payrollTotal: '10200000',
        glCredit: '10200000',
        glDebit: '10200000',
        glClosingCredit: '0',
        delta: '0',
        unpaidRemaining: '0',
        status: 'matched',
      },
      {
        fund: 'health',
        accountCode: '3384',
        payrollEmployee: '600000',
        payrollEmployer: '1200000',
        payrollTotal: '1800000',
        glCredit: '1800000',
        glDebit: '0',
        glClosingCredit: '1800000',
        delta: '0',
        unpaidRemaining: '1800000',
        status: 'partial_payment',
      },
      {
        fund: 'unemployment',
        accountCode: '3386',
        payrollEmployee: '400000',
        payrollEmployer: '400000',
        payrollTotal: '800000',
        glCredit: '0',
        glDebit: '0',
        glClosingCredit: '0',
        delta: '800000',
        unpaidRemaining: '800000',
        status: 'unposted',
      },
      {
        fund: 'union',
        accountCode: '3382',
        payrollEmployee: '0',
        payrollEmployer: '800000',
        payrollTotal: '800000',
        glCredit: '800000',
        glDebit: '800000',
        glClosingCredit: '0',
        delta: '0',
        unpaidRemaining: '0',
        status: 'matched',
      },
    ],
    c12: {
      imported: true,
      reconcileId: '00000000-0000-7000-8000-000000000202',
      status: 'confirmed',
      c12Total: '13000000',
      payrollBhxhTotal: '12800000',
      diffTotal: '200000',
      missingCount: 1,
      extraCount: 0,
      diffCount: 1,
    },
    movements: {
      d02Increase: 1,
      d02Adjust: 2,
      d02Decrease: 0,
      d02Total: 3,
    },
    tk1ts: {
      activeEmployeeCount: 10,
      withInsuranceCount: 8,
      missingInsuranceCount: 2,
      erasedCount: 1,
    },
  };
}

function sampleExplain(): HrPayrollBhxhReconcileExplainResult {
  return {
    ai: 'off',
    tainted: true,
    month: '2026-03',
    legalEntityId: ENTITY_ID,
    regime: 'tt99',
    summary:
      'Tháng 2026-03 (TT99): tổng nghĩa vụ bảo hiểm & KPCĐ: 13.600.000 đồng, quỹ 3386 chưa ghi sổ 800.000 đồng.',
    highlights: [
      'C12: 13.000.000 đồng so với BHXH bảng lương: 12.800.000 đồng (chênh lệch: +200.000 đồng).',
    ],
    nextActions: ['Bổ sung mã số BHXH (TK1-TS) cho 2 nhân sự đang làm việc.'],
    deterministicSummary:
      'Tháng 2026-03 (TT99): tổng nghĩa vụ bảo hiểm & KPCĐ: 13.600.000 đồng, quỹ 3386 chưa ghi sổ 800.000 đồng.',
  };
}

function collectLeafValues(obj: unknown, out: string[] = []): string[] {
  if (typeof obj === 'string') out.push(obj);
  else if (obj && typeof obj === 'object') {
    for (const v of Object.values(obj as Record<string, unknown>)) collectLeafValues(v, out);
  }
  return out;
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('HrBhxhFundReconcilePanel UI & i18n (#8608)', () => {
  beforeEach(() => {
    cache.lastReadInput = null;
    cache.lastExplainInput = null;
  });

  it('renders KPI strip, 4 fund rows (3383/3384/3386/3382), C12/D02-LT/TK1-TS badges, and inline Ly audit box with unique IDs', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrBhxhFundReconcilePanel
            orgSlug="cty-mau"
            initialMonth="2026-03"
            dataOverride={sampleData()}
            initialExplainOverride={sampleExplain()}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('id="hr-bhxh-fund-reconcile"');
    expect(html).toContain('id="hr-bhxh-fund-reconcile-month"');
    expect(html).toContain('id="hr-bhxh-fund-reconcile-entity"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-panel"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-regime-badge"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-c12-badge"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-d02-badge"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-tk1ts-badge"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-kpi-total"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-kpi-c12"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-kpi-c12-diff"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-kpi-d02"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-table"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-row-3383"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-row-3384"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-row-3386"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-row-3382"');
    expect(html).toContain('data-testid="hr-bhxh-fund-reconcile-explain-box"');
    expect(html).toContain('13.600.000');
    expect(html).toContain('13.000.000');
    expect(html).toContain('min-h-11');
    expect(html).toContain('tabular-nums');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders clean ErrorText fallback on RBAC or server error and warning when GL is unavailable', () => {
    setActiveLocale('vi');
    const errHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrBhxhFundReconcilePanel
            orgSlug="cty-mau"
            errorOverride={new Error('Bạn không có quyền truy cập')}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(errHtml).toContain('Bạn không có quyền truy cập');
    expect(errHtml).toContain('data-testid="hr-bhxh-fund-reconcile-panel"');

    const finOffHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrBhxhFundReconcilePanel
            orgSlug="cty-mau"
            dataOverride={{
              ...sampleData(),
              glAvailable: false,
              glWarning: 'Mô-đun Kế toán đang tắt',
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(finOffHtml).toContain('Mô-đun Kế toán đang tắt');
  });

  it('keeps full VI/EN i18n key parity with zero em/en dashes and zero raw < or >', () => {
    expect(collectLeafKeys(viMessages.hrDeclarations.bhxhFundReconcile)).toEqual(
      collectLeafKeys(en.hrDeclarations.bhxhFundReconcile),
    );
    expect(collectLeafKeys(viMessages.commands.hr.payroll.bhxh_reconcile)).toEqual(
      collectLeafKeys(en.commands.hr.payroll.bhxh_reconcile),
    );
    expect(viMessages.aiMeter.features.hr_payroll_bhxh_reconcile_explain).toBeTruthy();
    expect(en.aiMeter.features.hr_payroll_bhxh_reconcile_explain).toBeTruthy();

    const texts = [
      ...collectLeafValues(viMessages.hrDeclarations.bhxhFundReconcile),
      ...collectLeafValues(en.hrDeclarations.bhxhFundReconcile),
      ...collectLeafValues(viMessages.commands.hr.payroll.bhxh_reconcile),
      ...collectLeafValues(en.commands.hr.payroll.bhxh_reconcile),
      viMessages.aiMeter.features.hr_payroll_bhxh_reconcile_explain,
      en.aiMeter.features.hr_payroll_bhxh_reconcile_explain,
    ];
    for (const s of texts) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/[<>]/);
    }
  });
});
