// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, decimal.js live PIT-split allowance preview, and VI/EN i18n checks for HR Stage 8C (#5424).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_KPI_COMMISSION_KINDS,
  HR_KPI_COMMISSION_STATUSES,
  HR_RECURRING_ALLOWANCE_CODES,
} from '@ludy/kernel-contract';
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
        payroll: {
          recurringAllowances: {
            list: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
            deactivate: vi.fn(),
          },
          kpiCommissions: {
            list: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
            approve: vi.fn(),
            reject: vi.fn(),
            cancel: vi.fn(),
          },
          raiseSimulator: {
            simulate: vi.fn(),
            impactSummary: vi.fn(),
            applyRaise: vi.fn(),
          },
          runs: {
            syncStage8c: vi.fn(),
          },
        },
        self: {
          compensation: {
            list: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  HrKpiCommissionsPanel,
  HrRaiseSimulatorPanel,
  HrRecurringAllowancesPanel,
  HrSelfCompensationCard,
  computeLiveAllowancePreview,
} = await import('../src/components/hr-stage8c-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 8C UI & PIT-split allowance preview (#5424)', () => {
  beforeEach(() => cache.current.clear());

  it('ships complete VI and EN Stage 8C translations, audit labels, and AI meter copy without em dashes', () => {
    for (const locale of [viMessages, en]) {
      expect(locale.hrPayroll.syncStage8c).toBeTruthy();
      expect(locale.hrPayroll.bd.kpiCommission).toBeTruthy();
      expect(locale.hrPayroll.in.kpiCommission).toBeTruthy();
      expect(locale.hrPayroll.stage8c.allowancesTitle).toBeTruthy();
      expect(locale.hrPayroll.stage8c.kpiTitle).toBeTruthy();
      expect(locale.hrPayroll.stage8c.simTitle).toBeTruthy();
      expect(locale.hrPayroll.stage8c.simLyBadge).toBeTruthy();
      for (const code of HR_RECURRING_ALLOWANCE_CODES) {
        expect(locale.hrPayroll.stage8c.allowanceCodes[code]).toBeTruthy();
      }
      for (const kind of HR_KPI_COMMISSION_KINDS) {
        expect(locale.hrPayroll.stage8c.kpiKinds[kind]).toBeTruthy();
        expect(locale.hrMy.compensation.kinds[kind]).toBeTruthy();
      }
      for (const status of HR_KPI_COMMISSION_STATUSES) {
        expect(locale.hrPayroll.stage8c.kpiStatuses[status]).toBeTruthy();
      }
      expect(locale.aiMeter.features.hr_raise_impact_summary).toBeTruthy();
      expect(locale.audit.objects.hr.recurring_allowance).toBeTruthy();
      expect(locale.audit.objects.hr.kpi_commission_entry).toBeTruthy();
      expect(locale.commands.hr.payroll.allowance.create).toBeTruthy();
      expect(locale.commands.hr.payroll.kpi.approve).toBeTruthy();
      expect(locale.commands.hr.payroll.raise.simulate).toBeTruthy();
      expect(locale.commands.hr.payroll.raise.apply).toBeTruthy();
      expect(locale.commands.hr.payroll.run.sync_stage8c).toBeTruthy();
      expect(locale.commands.hr.self.compensation.list).toBeTruthy();
      expect(JSON.stringify(locale.hrPayroll.stage8c)).not.toContain('\u2014');
      expect(JSON.stringify(locale.hrMy.compensation)).not.toContain('\u2014');
    }
  });

  it('computes live decimal.js PIT-exempt vs taxable allowance splits and detects cap excess', () => {
    // Lunch allowance 1,500,000 VND in 2026-11 -> 1,200,000 exempt (Decree 128/2025/ND-CP) + 300,000 taxable.
    expect(computeLiveAllowancePreview('lunch', '1500000', '', '2026-11')).toEqual({
      capLimit: '1200000',
      exemptAmount: '1200000',
      taxableAmount: '300000',
      capExceeded: false,
    });

    // Explicit exempt above cap flags capExceeded.
    expect(computeLiveAllowancePreview('phone', '1200000', '1100000', '2026-11').capExceeded).toBe(true);

    // Housing has 0 statutory full-exemption cap -> 100% taxable by default.
    expect(computeLiveAllowancePreview('housing', '3000000', '', '2026-11')).toEqual({
      capLimit: '0',
      exemptAmount: '0',
      taxableAmount: '3000000',
      capExceeded: false,
    });
  });

  it('renders HrRecurringAllowancesPanel, HrKpiCommissionsPanel, HrRaiseSimulatorPanel (AI-off + proposal badge), and HrSelfCompensationCard', () => {
    const empId = '00000000-0000-7000-8000-000000000801';
    const leId = '00000000-0000-7000-8000-000000000901';

    const allowHtml = wrap(
      <HrRecurringAllowancesPanel
        legalEntityId={leId}
        employeesOverride={[{ id: empId, name: 'Trần Thị Thu' }]}
        allowancesOverride={[
          {
            id: '00000000-0000-7000-8000-000000000811',
            legalEntityId: leId,
            employeeId: empId,
            employeeName: 'Trần Thị Thu',
            code: 'lunch',
            label: 'Phụ cấp ăn trưa',
            amount: '1500000',
            taxExemptAmount: '1200000',
            taxableAmount: '300000',
            calcBasis: 'flat_monthly',
            prorateCapDays: null,
            capLimit: '1200000',
            capExceeded: false,
            capRuleId: 'vn.lunch.2025-06',
            namedInContract: true,
            active: true,
            effectiveFrom: '2026-01-01',
            effectiveTo: null,
            note: null,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z',
          },
        ]}
      />,
      'vi',
    );
    expect(allowHtml).toContain('hr-stage8c-allowances-panel');
    expect(allowHtml).toContain('hr-allowance-row');
    expect(allowHtml).toContain('Phụ cấp ăn trưa');

    const kpiHtml = wrap(
      <HrKpiCommissionsPanel
        legalEntityId={leId}
        month="2026-11"
        draft={true}
        employees={[{ id: empId, name: 'Trần Thị Thu' }]}
        entriesOverride={[
          {
            id: '00000000-0000-7000-8000-000000000821',
            legalEntityId: leId,
            employeeId: empId,
            employeeName: 'Trần Thị Thu',
            periodMonth: '2026-11',
            kind: 'commission',
            amount: '4500000',
            title: 'Hoa hồng quý 4',
            note: null,
            status: 'draft',
            reviewedBy: null,
            reviewedAt: null,
            decisionNote: null,
            payrollRunId: null,
            createdBy: null,
            createdAt: '2026-11-05T00:00:00.000Z',
            updatedAt: '2026-11-05T00:00:00.000Z',
            canApprove: true,
            canEdit: true,
            canCancel: true,
          },
        ]}
      />,
      'vi',
    );
    expect(kpiHtml).toContain('hr-stage8c-kpi-panel');
    expect(kpiHtml).toContain('hr-kpi-approve');
    expect(kpiHtml).toContain('Hoa hồng quý 4');

    const simHtml = wrap(
      <HrRaiseSimulatorPanel
        legalEntityId={leId}
        defaultOpen={true}
        simulationOverride={{
          legalEntityId: leId,
          month: '2026-11',
          workingDays: '26',
          rulesUsed: [],
          totals: {
            employeeCount: 1,
            raisedCount: 1,
            currentBaseWage: '20000000',
            proposedBaseWage: '22000000',
            deltaBaseWage: '2000000',
            recurringAllowanceTotal: '1500000',
            recurringAllowanceExempt: '1200000',
            recurringAllowanceTaxable: '300000',
            currentGross: '21500000',
            proposedGross: '23500000',
            deltaGross: '2000000',
            currentEmployerInsurance: '4300000',
            proposedEmployerInsurance: '4730000',
            deltaEmployerInsurance: '430000',
            currentPit: '410000',
            proposedPit: '589000',
            deltaPit: '179000',
            currentNet: '18990000',
            proposedNet: '20601000',
            deltaNet: '1611000',
            currentEmployerCost: '26200000',
            proposedEmployerCost: '28670000',
            deltaEmployerCost: '2470000',
            annualizedDeltaEmployerCost: '29640000',
          },
          rows: [
            {
              employeeId: empId,
              employeeName: 'Trần Thị Thu',
              departmentId: null,
              departmentName: 'Kinh doanh',
              payBasis: 'monthly',
              appliedMode: 'percent',
              appliedValue: '10',
              currentBaseWage: '20000000',
              proposedBaseWage: '22000000',
              deltaBaseWage: '2000000',
              deltaBasePercent: '10',
              recurringAllowanceTotal: '1500000',
              recurringAllowanceExempt: '1200000',
              recurringAllowanceTaxable: '300000',
              currentGross: '21500000',
              proposedGross: '23500000',
              deltaGross: '2000000',
              currentEmployerInsurance: '4300000',
              proposedEmployerInsurance: '4730000',
              deltaEmployerInsurance: '430000',
              currentPit: '410000',
              proposedPit: '589000',
              deltaPit: '179000',
              currentNet: '18990000',
              proposedNet: '20601000',
              deltaNet: '1611000',
              currentEmployerCost: '26200000',
              proposedEmployerCost: '28670000',
              deltaEmployerCost: '2470000',
              annualizedDeltaEmployerCost: '29640000',
              latestEffectiveFrom: '2026-01-01',
            },
          ],
        }}
        impactOverride={{
          legalEntityId: leId,
          month: '2026-11',
          tainted: true,
          summary: 'Mô phỏng kỳ 2026-11 trên 1 nhân sự: chi phí doanh nghiệp tăng 2.470.000 đồng/tháng.',
          highlights: ['Thực lĩnh nhân viên tăng 1.611.000 đồng.'],
          ai: { ok: false, reason: 'off' },
        }}
      />,
      'vi',
    );
    expect(simHtml).toContain('hr-stage8c-raise-simulator');
    expect(simHtml).toContain('hr-sim-ly-impact');
    expect(simHtml).toContain('hr-sim-ly-off-notice');
    expect(simHtml).toContain('Bản nháp AI - Tham khảo');
    expect(simHtml).toContain('hr-sim-apply');

    const selfHtml = wrap(
      <HrSelfCompensationCard
        dataOverride={{
          linked: true,
          allowances: [
            {
              id: '00000000-0000-7000-8000-000000000811',
              code: 'lunch',
              label: 'Phụ cấp ăn trưa',
              amount: '1500000',
              taxExemptAmount: '1200000',
              taxableAmount: '300000',
              calcBasis: 'flat_monthly',
              prorateCapDays: null,
              namedInContract: true,
              active: true,
              effectiveFrom: '2026-01-01',
              effectiveTo: null,
            },
          ],
          approvedCommissions: [
            {
              id: '00000000-0000-7000-8000-000000000822',
              periodMonth: '2026-11',
              kind: 'kpi_bonus',
              amount: '3000000',
              title: 'Thưởng KPI tháng 11',
              reviewedAt: '2026-11-10T00:00:00.000Z',
            },
          ],
        }}
      />,
      'en',
    );
    expect(selfHtml).toContain('hr-my-compensation-card');
    expect(selfHtml).toContain('hr-my-allowance-row');
    expect(selfHtml).toContain('hr-my-commission-row');
  });
});
