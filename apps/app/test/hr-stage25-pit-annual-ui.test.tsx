// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and VI/EN i18n parity tests for Stage 25 S25-1 Annual PIT-to-GL 3335 Reconciliation (#8575).
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPayrollPitAnnualExplainResult,
  HrPayrollPitAnnualReconcileResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  lastReconcileInput: null as unknown,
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
        pitAnnual: {
          reconcile: (input: unknown) => {
            cache.lastReconcileInput = input;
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

const { HrPitAnnualReconcilePanel } = await import(
  '../src/components/hr-pit-annual-reconcile-panel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000101';

function sampleData(): HrPayrollPitAnnualReconcileResult {
  const months = Array.from({ length: 12 }, (_, idx) => {
    const m = `2026-${String(idx + 1).padStart(2, '0')}`;
    if (m === '2026-03') {
      return {
        month: m,
        frozenRunCount: 1,
        employeePit: '12000000',
        contractorPit: '3000000',
        expectedPit: '15000000',
        gl3335Credit: '10000000',
        gl3335Debit: '8000000',
        delta: '5000000',
        status: 'mismatch' as const,
      };
    }
    return {
      month: m,
      frozenRunCount: 0,
      employeePit: '0',
      contractorPit: '0',
      expectedPit: '0',
      gl3335Credit: '0',
      gl3335Debit: '0',
      delta: '0',
      status: 'not_due' as const,
    };
  });

  return {
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Công ty Mẫu',
    taxYear: 2026,
    glAvailable: true,
    glWarning: null,
    employeePitTotal: '12000000',
    contractorPitTotal: '3000000',
    expectedTotalPit: '15000000',
    gl3335OpeningCredit: '0',
    gl3335OpeningDebit: '0',
    gl3335AnnualCredit: '10000000',
    gl3335AnnualDebit: '8000000',
    gl3335ClosingCredit: '2000000',
    gl3335ClosingDebit: '0',
    annualDelta: '5000000',
    unpaidRemaining: '7000000',
    status: 'mismatch',
    months,
    checklist: {
      total: 10,
      eligible: 8,
      authorized: 6,
      pendingAuth: 2,
      declined: 1,
      missing03Tncn: 2,
      erasedCount: 1,
    },
  };
}

function sampleExplain(): HrPayrollPitAnnualExplainResult {
  return {
    ai: 'off',
    tainted: true,
    taxYear: 2026,
    legalEntityId: ENTITY_ID,
    status: 'mismatch',
    summary: 'Năm 2026 có 5.000.000 đồng chênh lệch TK 3335 và còn phải nộp 7.000.000 đồng.',
    highlights: ['Tháng 2026-03 lệch 5.000.000 đồng giữa 05-1 + 05-2 và TK 3335.'],
    nextActions: ['Cấp 2 chứng từ 03/TNCN còn thiếu và đối chiếu tháng 2026-03.'],
    deterministicSummary:
      'Năm 2026 có 5.000.000 đồng chênh lệch TK 3335 và còn phải nộp 7.000.000 đồng.',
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

describe('HrPitAnnualReconcilePanel UI & i18n (#8575)', () => {
  beforeEach(() => {
    cache.lastReconcileInput = null;
    cache.lastExplainInput = null;
  });

  it('renders KPI strip, 08/UQ & 03/TNCN checklist badges, 12 monthly rows, and inline Ly audit box', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPitAnnualReconcilePanel
            orgSlug="cty-mau"
            initialYear={2026}
            dataOverride={sampleData()}
            initialExplainOverride={sampleExplain()}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="hr-pit-annual-reconcile-panel"');
    expect(html).toContain('data-testid="hr-pit-annual-year"');
    expect(html).toContain('data-testid="hr-pit-annual-entity"');
    expect(html).toContain('data-testid="hr-pit-annual-summary-banner"');
    expect(html).toContain('data-testid="hr-pit-annual-status-badge"');
    expect(html).toContain('data-testid="hr-pit-annual-missing-03-badge"');
    expect(html).toContain('data-testid="hr-pit-annual-kpi-expected"');
    expect(html).toContain('data-testid="hr-pit-annual-kpi-gl-credit"');
    expect(html).toContain('data-testid="hr-pit-annual-kpi-delta"');
    expect(html).toContain('data-testid="hr-pit-annual-kpi-unpaid"');
    expect(html).toContain('data-testid="hr-pit-annual-table"');
    expect(html).toContain('data-testid="hr-pit-annual-row-2026-01"');
    expect(html).toContain('data-testid="hr-pit-annual-row-2026-03"');
    expect(html).toContain('data-testid="hr-pit-annual-row-2026-12"');
    expect(html).toContain('data-testid="hr-pit-annual-explain-btn"');
    expect(html).toContain('data-testid="hr-pit-annual-explain-box"');
    expect(html).toContain('15.000.000');
    expect(html).toContain('7.000.000');
    expect(html).toContain('min-h-11');
    expect(html).toContain('tabular-nums');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders clean ErrorText fallback on RBAC or server error and warning when GL is unavailable', () => {
    setActiveLocale('vi');
    const errHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPitAnnualReconcilePanel
            orgSlug="cty-mau"
            errorOverride={new Error('Bạn không có quyền truy cập')}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(errHtml).toContain('Bạn không có quyền truy cập');
    expect(errHtml).toContain('data-testid="hr-pit-annual-reconcile-panel"');

    const finOffHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPitAnnualReconcilePanel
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

  it('initializes taxYearInput and legalEntityId from dataOverride when initialYear is omitted (#8630)', () => {
    setActiveLocale('vi');
    const overrideEntityId = '00000000-0000-7000-8000-000000000202';
    const overrideData: HrPayrollPitAnnualReconcileResult = {
      ...sampleData(),
      taxYear: 2024,
      legalEntityId: overrideEntityId,
      legalEntityName: 'Chi nhánh Miền Nam',
    };

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPitAnnualReconcilePanel orgSlug="cty-mau" dataOverride={overrideData} />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toMatch(
      /<input[^>]*data-testid="hr-pit-annual-year"[^>]*value="2024"|<input[^>]*value="2024"[^>]*data-testid="hr-pit-annual-year"/,
    );
    expect(html).toContain('href="/o/cty-mau/ledger?period=2024"');
    expect(html).toMatch(
      new RegExp(
        `<option[^>]*value="${overrideEntityId}"[^>]*selected|selected[^>]*value="${overrideEntityId}"`,
      ),
    );
    expect(html).toContain('Chi nhánh Miền Nam');

    const withInitialYearHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPitAnnualReconcilePanel
            orgSlug="cty-mau"
            initialYear={2025}
            dataOverride={overrideData}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(withInitialYearHtml).toMatch(
      /<input[^>]*data-testid="hr-pit-annual-year"[^>]*value="2025"|<input[^>]*value="2025"[^>]*data-testid="hr-pit-annual-year"/,
    );
    expect(withInitialYearHtml).toMatch(
      new RegExp(
        `<option[^>]*value="${overrideEntityId}"[^>]*selected|selected[^>]*value="${overrideEntityId}"`,
      ),
    );
  });

  it('keeps full VI/EN i18n key parity with zero em/en dashes and zero raw < or >', () => {
    expect(collectLeafKeys(viMessages.hrDeclarations.pitAnnual)).toEqual(
      collectLeafKeys(en.hrDeclarations.pitAnnual),
    );
    expect(collectLeafKeys(viMessages.commands.hr.payroll.pit_annual)).toEqual(
      collectLeafKeys(en.commands.hr.payroll.pit_annual),
    );
    expect(viMessages.aiMeter.features.hr_payroll_pit_annual_explain).toBeTruthy();
    expect(en.aiMeter.features.hr_payroll_pit_annual_explain).toBeTruthy();

    const texts = [
      ...collectLeafValues(viMessages.hrDeclarations.pitAnnual),
      ...collectLeafValues(en.hrDeclarations.pitAnnual),
      ...collectLeafValues(viMessages.commands.hr.payroll.pit_annual),
      ...collectLeafValues(en.commands.hr.payroll.pit_annual),
      viMessages.aiMeter.features.hr_payroll_pit_annual_explain,
      en.aiMeter.features.hr_payroll_pit_annual_explain,
    ];
    for (const s of texts) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/[<>]/);
    }
  });
});
