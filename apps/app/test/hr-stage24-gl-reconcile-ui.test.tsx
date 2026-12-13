// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and VI/EN i18n parity tests for Stage 24 S24-1 Payroll-to-GL Reconciliation (#8527).
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPayrollGlReconcileExplainResult,
  HrPayrollGlReconcileResult,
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
      list: () => Promise.resolve([{ id: '00000000-0000-7000-8000-000000000101', name: 'Công ty Mẫu', isDefault: true }]),
    },
    hr: {
      payroll: {
        glReconcile: {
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

const { HrPayrollGlReconcilePanel } = await import('../src/components/hr-payroll-gl-reconcile-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000101';
const RUN_ID = '00000000-0000-7000-8000-000000000201';
const PROP_ID = '00000000-0000-7000-8000-000000000301';

function sampleData(): HrPayrollGlReconcileResult {
  return {
    month: '2026-03',
    quarter: '2026-Q1',
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Công ty Mẫu',
    regime: 'tt133',
    chartVersion: '2026.1',
    regimeSource: 'finance',
    mapStatus: 'commentary',
    adjustmentRuleStatus: 'commentary',
    glAvailable: true,
    frozenRunCount: 1,
    runIds: [RUN_ID],
    hasAdjustments: false,
    incompleteBreakdownLines: 0,
    proposals: {
      pendingPostingCount: 1,
      approvedPostingCount: 0,
      pendingPaymentCount: 0,
      approvedPaymentCount: 0,
      latestPendingPostingProposalId: PROP_ID,
      latestPendingPaymentProposalId: null,
    },
    totals: {
      expectedAccrued: '54000000',
      glPeriodCredit: '40000000',
      glPeriodDebit: '40000000',
      accrualDelta: '14000000',
      unpaidRemaining: '14000000',
      expectedExpenseDebit: '60000000',
      glExpenseDebit: '60000000',
      expenseDelta: '0',
    },
    accounts: [
      {
        accountCode: '334',
        kind: 'wages',
        expectedAccrued: '40000000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '40000000',
        glPeriodDebit: '40000000',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '0',
        unpaidRemaining: '0',
        status: 'matched',
      },
      {
        accountCode: '3383',
        kind: 'social_insurance',
        expectedAccrued: '9000000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '9000000',
        unpaidRemaining: '9000000',
        status: 'unposted',
      },
      {
        accountCode: '3384',
        kind: 'health_insurance',
        expectedAccrued: '2250000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '2250000',
        unpaidRemaining: '2250000',
        status: 'unposted',
      },
      {
        accountCode: '3385',
        kind: 'unemployment_insurance',
        expectedAccrued: '1000000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '1000000',
        unpaidRemaining: '1000000',
        status: 'unposted',
      },
      {
        accountCode: '3382',
        kind: 'union_fee',
        expectedAccrued: '750000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '750000',
        unpaidRemaining: '750000',
        status: 'unposted',
      },
      {
        accountCode: '3335',
        kind: 'pit',
        expectedAccrued: '1000000',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '1000000',
        unpaidRemaining: '1000000',
        status: 'unposted',
      },
      {
        accountCode: '141',
        kind: 'advance_recovery',
        expectedAccrued: '0',
        glOpeningCredit: '0',
        glOpeningDebit: '0',
        glPeriodCredit: '0',
        glPeriodDebit: '0',
        glClosingCredit: '0',
        glClosingDebit: '0',
        accrualDelta: '0',
        unpaidRemaining: '0',
        status: 'not_due',
      },
    ],
    expenseAccounts: [
      { accountCode: '6422', expectedDebit: '60000000', glPeriodDebit: '60000000', delta: '0' },
    ],
    pitTieOut: {
      quarter: '2026-Q1',
      monthExpectedPit: '1000000',
      monthGl3335Credit: '0',
      monthDelta: '1000000',
      quarterExpectedPit: '2500000',
      quarterGl3335Credit: '1500000',
      quarterGl3335Debit: '0',
      quarterDelta: '1000000',
      frozenMonthsInQuarter: ['2026-02', '2026-03'],
      status: 'mismatch',
    },
  };
}

function sampleExplain(): HrPayrollGlReconcileExplainResult {
  return {
    ai: 'off',
    tainted: true,
    month: '2026-03',
    quarter: '2026-Q1',
    legalEntityId: ENTITY_ID,
    regime: 'tt133',
    mapStatus: 'commentary',
    summary: 'Tháng 2026-03 có 14.000.000 đồng chênh lệch ghi Có trên sổ cái.',
    highlights: ['TK 3383 chưa ghi sổ 9.000.000 đồng.'],
    nextActions: ['Duyệt đề xuất hạch toán đang chờ trong Hộp thư.'],
    deterministicSummary: 'Tháng 2026-03 có 14.000.000 đồng chênh lệch ghi Có trên sổ cái.',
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

describe('HrPayrollGlReconcilePanel UI & i18n (#8527)', () => {
  beforeEach(() => {
    cache.lastReadInput = null;
    cache.lastExplainInput = null;
  });

  it('renders KPI strip, 334/338x/3335/141 rows, #2535 commentary notice, 05/KK-TNCN tie-out card, and inline Ly explanation box', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollGlReconcilePanel
            orgSlug="cty-mau"
            initialMonth="2026-03"
            dataOverride={sampleData()}
            initialExplainOverride={sampleExplain()}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="hr-gl-reconcile-panel"');
    expect(html).toContain('data-testid="hr-gl-reconcile-month"');
    expect(html).toContain('data-testid="hr-gl-reconcile-entity"');
    expect(html).toContain('data-testid="hr-gl-reconcile-map-notice"');
    expect(html).toContain('data-testid="hr-gl-reconcile-kpi-expected"');
    expect(html).toContain('data-testid="hr-gl-reconcile-kpi-gl-credit"');
    expect(html).toContain('data-testid="hr-gl-reconcile-kpi-delta"');
    expect(html).toContain('data-testid="hr-gl-reconcile-kpi-unpaid"');
    expect(html).toContain('data-testid="hr-gl-reconcile-table"');
    for (const code of ['334', '3383', '3384', '3385', '3382', '3335', '141']) {
      expect(html).toContain(`data-testid="hr-gl-reconcile-row-${code}"`);
    }
    expect(html).toContain('data-testid="hr-gl-reconcile-pit-tieout"');
    expect(html).toContain('2026-Q1');
    expect(html).toContain('data-testid="hr-gl-reconcile-explain-btn"');
    expect(html).toContain('data-testid="hr-gl-reconcile-explain-box"');
    expect(html).toContain('14.000.000');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders clean ErrorText fallback on RBAC or server error', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollGlReconcilePanel
            orgSlug="cty-mau"
            errorOverride={new Error('Bạn không có quyền truy cập')}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('Bạn không có quyền truy cập');
    expect(html).toContain('data-testid="hr-gl-reconcile-panel"');
  });

  it('keeps full VI/EN i18n key parity with zero em/en dashes and zero raw < or >', () => {
    expect(collectLeafKeys(viMessages.hrDeclarations.glReconcile)).toEqual(
      collectLeafKeys(en.hrDeclarations.glReconcile),
    );
    expect(collectLeafKeys(viMessages.hrPayroll.glReconcileCard)).toEqual(
      collectLeafKeys(en.hrPayroll.glReconcileCard),
    );
    expect(collectLeafKeys(viMessages.commands.hr.payroll.gl_reconcile)).toEqual(
      collectLeafKeys(en.commands.hr.payroll.gl_reconcile),
    );
    expect(viMessages.aiMeter.features.hr_payroll_gl_reconcile_explain).toBeTruthy();
    expect(en.aiMeter.features.hr_payroll_gl_reconcile_explain).toBeTruthy();

    const texts = [
      ...collectLeafValues(viMessages.hrDeclarations.glReconcile),
      ...collectLeafValues(en.hrDeclarations.glReconcile),
      ...collectLeafValues(viMessages.hrPayroll.glReconcileCard),
      ...collectLeafValues(en.hrPayroll.glReconcileCard),
      ...collectLeafValues(viMessages.commands.hr.payroll.gl_reconcile),
      ...collectLeafValues(en.commands.hr.payroll.gl_reconcile),
      viMessages.aiMeter.features.hr_payroll_gl_reconcile_explain,
      en.aiMeter.features.hr_payroll_gl_reconcile_explain,
    ];
    for (const s of texts) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/[<>]/);
    }
  });
});
