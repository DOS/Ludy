// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and VI/EN i18n parity tests for Stage 27 S27-1 Offboarding Settlement Hub (#8650).
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrOffboardingExplainBlockersResult,
  HrOffboardingSettlementHubResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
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
        offboarding: {
          explainBlockers: vi.fn(),
          clearanceRemind: vi.fn(),
          syncFinalSettlement: vi.fn(),
        },
      },
    },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    queryClient: cache.current,
  };
});

const { HrOffboardingHubPanel } = await import(
  '../src/components/hr/HrOffboardingHubPanel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000101';
const EMP_1 = '00000000-0000-7000-8000-000000002701';
const EMP_2 = '00000000-0000-7000-8000-000000002702';
const RUN_ID = '00000000-0000-7000-8000-000000002799';
const LINE_ID = '00000000-0000-7000-8000-000000002788';

function sampleHubData(): HrOffboardingSettlementHubResult {
  return {
    month: '2026-03',
    legalEntityId: ENTITY_ID,
    legalEntityName: 'Công ty Mẫu',
    totals: {
      employeeCount: 2,
      readyCount: 1,
      blockedCount: 1,
      erasedCount: 0,
      estimatedFinalPayNet: '25000000',
      unusedLeaveDays: '3',
      leavePayoutEstimate: '2300000',
      openAdvanceClawbackTotal: '1500000',
      severanceEstimate: '5000000',
      totalNetPayable: '30800000',
      unreturnedAssetsCount: 1,
      pendingTasksCount: 1,
      pendingLeaveRequestsCount: 0,
      pendingAttendanceCorrectionsCount: 0,
      unconfirmedTimesheetsCount: 0,
      openSalaryAdvancesCount: 1,
      cert03IssuedCount: 1,
      cert03EligibleCount: 0,
      cert03MissingTaxCodeCount: 1,
      d02ReadyCount: 0,
      d02NeedsInsuranceNoCount: 1,
      d02ReportedCount: 1,
    },
    blockerCounts: {
      unreturned_assets: 1,
      pending_tasks: 1,
      pending_leave: 0,
      pending_attendance_corrections: 0,
      unconfirmed_timesheets: 0,
      open_salary_advances: 1,
      missing_tax_code: 1,
      missing_insurance_no: 1,
      settlement_not_synced: 1,
    },
    employees: [
      {
        employeeId: EMP_1,
        displayName: 'Nguyễn Văn Nghỉ',
        jobTitle: 'Kế toán viên',
        departmentName: 'Tài chính',
        employeeStatus: 'active',
        endedOn: '2026-03-25',
        asOfDate: '2026-03-25',
        inTargetMonth: true,
        estimatedFinalPayNet: '15000000',
        unusedLeaveDays: '3',
        leavePayoutEstimate: '2300000',
        openAdvanceClawbackTotal: '1500000',
        severanceEstimate: '5000000',
        totalNetPayable: '20800000',
        payrollRunId: RUN_ID,
        payrollRunStatus: 'draft',
        payrollLineId: LINE_ID,
        settlementSynced: false,
        unreturnedAssetsCount: 1,
        pendingTasksCount: 1,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 1,
        blockingItemsCount: 3,
        cert03Readiness: 'missing_tax_code',
        d02DecreaseReadiness: 'needs_insurance_no',
        d02DecreaseListed: false,
        blockers: [
          'unreturned_assets',
          'pending_tasks',
          'open_salary_advances',
          'missing_tax_code',
          'missing_insurance_no',
          'settlement_not_synced',
        ],
      },
      {
        employeeId: EMP_2,
        displayName: 'Trần Thị Xong',
        jobTitle: 'Nhân viên kinh doanh',
        departmentName: 'Kinh doanh',
        employeeStatus: 'ended',
        endedOn: '2026-03-31',
        asOfDate: '2026-03-31',
        inTargetMonth: true,
        estimatedFinalPayNet: '10000000',
        unusedLeaveDays: '0',
        leavePayoutEstimate: '0',
        openAdvanceClawbackTotal: '0',
        severanceEstimate: '0',
        totalNetPayable: '10000000',
        payrollRunId: null,
        payrollRunStatus: null,
        payrollLineId: null,
        settlementSynced: true,
        unreturnedAssetsCount: 0,
        pendingTasksCount: 0,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 0,
        blockingItemsCount: 0,
        cert03Readiness: 'issued',
        d02DecreaseReadiness: 'reported',
        d02DecreaseListed: true,
        blockers: [],
      },
    ],
  };
}

function sampleExplain(): HrOffboardingExplainBlockersResult {
  return {
    ai: 'used',
    tainted: true,
    month: '2026-03',
    legalEntityId: ENTITY_ID,
    summary:
      'Tháng 2026-03: 1/2 nhân sự nghỉ việc còn vướng mục chặn bàn giao; tổng thực nhận dự kiến: 30.800.000 đồng.',
    highlights: [
      'Tài sản chưa thu hồi: 1, đầu mục bàn giao chưa xong: 1, tạm ứng mở: 1.',
      'Hồ sơ: 03/TNCN thiếu MST: 1, D02-LT thiếu số BHXH: 1.',
    ],
    nextActions: [
      'Thu hồi tài sản, đồng bộ lương nháp và bổ sung MST / số BHXH trước khi chốt.',
    ],
    deterministicSummary:
      'Tháng 2026-03: 1/2 nhân sự nghỉ việc còn vướng mục chặn bàn giao; tổng thực nhận dự kiến: 30.800.000 đồng.',
  };
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(key);
    else out.push(...collectLeafKeys(v, key));
  }
  return out.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    out.push(...collectLeafValues(v));
  }
  return out;
}

describe('HR Stage 27 S27-1 Offboarding Settlement Hub UI (#8650)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
  });

  it('renders settlement rows, 03/TNCN & D02-LT badges, unique hr-offboarding-hub-* IDs, and inline Ly box', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingHubPanel
            orgSlug="cty-mau"
            entities={[{ id: ENTITY_ID, name: 'Công ty Mẫu' }]}
            dataOverride={sampleHubData()}
            initialExplainOverride={sampleExplain()}
            onInspectEmployee={() => {}}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('id="hr-offboarding-hub"');
    expect(html).toContain('id="hr-offboarding-hub-month"');
    expect(html).toContain('data-testid="hr-offboarding-hub-panel"');
    expect(html).toContain('data-testid="hr-offboarding-hub-cert03-badge"');
    expect(html).toContain('data-testid="hr-offboarding-hub-d02-badge"');
    expect(html).toContain('data-testid="hr-offboarding-hub-kpi-net"');
    expect(html).toContain('data-testid="hr-offboarding-hub-table"');
    expect(html).toContain(`data-testid="hr-offboarding-hub-row-${EMP_1}"`);
    expect(html).toContain(`data-testid="hr-offboarding-hub-sync-${EMP_1}"`);
    expect(html).toContain(`data-testid="hr-offboarding-hub-remind-${EMP_1}"`);
    expect(html).toContain(`data-testid="hr-offboarding-hub-inspect-${EMP_1}"`);
    expect(html).toContain('data-testid="hr-offboarding-hub-explain-box"');
    expect(html).toContain('30.800.000');
    expect(html).toContain('03/TNCN:');
    expect(html).toContain('D02-LT:');
    expect(html).toContain('min-h-11');
    expect(html).toContain('tabular-nums');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders empty state and error fallback cleanly', () => {
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingHubPanel
            orgSlug="cty-mau"
            dataOverride={{
              ...sampleHubData(),
              totals: {
                ...sampleHubData().totals,
                employeeCount: 0,
                readyCount: 0,
                blockedCount: 0,
                totalNetPayable: '0',
                cert03IssuedCount: 0,
                cert03MissingTaxCodeCount: 0,
                d02NeedsInsuranceNoCount: 0,
                d02ReportedCount: 0,
              },
              employees: [],
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain('Không có hồ sơ nghỉ việc trong tháng này');

    const errHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingHubPanel
            orgSlug="cty-mau"
            errorOverride={new Error('Bạn không có quyền truy cập')}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(errHtml).toContain('Bạn không có quyền truy cập');
  });

  it('keeps full VI/EN i18n key parity with zero em/en dashes and zero raw < or >', () => {
    expect(collectLeafKeys(viMessages.hrEmployees.offboardingHub)).toEqual(
      collectLeafKeys(en.hrEmployees.offboardingHub),
    );
    expect(viMessages.commands.hr.offboarding.settlement_hub).toBeTruthy();
    expect(en.commands.hr.offboarding.settlement_hub).toBeTruthy();
    expect(viMessages.commands.hr.offboarding.ai_audit).toBeTruthy();
    expect(en.commands.hr.offboarding.ai_audit).toBeTruthy();
    expect(viMessages.aiMeter.features.hr_offboarding_blocker_explain).toBeTruthy();
    expect(en.aiMeter.features.hr_offboarding_blocker_explain).toBeTruthy();

    const texts = [
      ...collectLeafValues(viMessages.hrEmployees.offboardingHub),
      ...collectLeafValues(en.hrEmployees.offboardingHub),
      viMessages.commands.hr.offboarding.settlement_hub,
      en.commands.hr.offboarding.settlement_hub,
      viMessages.commands.hr.offboarding.ai_audit,
      en.commands.hr.offboarding.ai_audit,
      viMessages.aiMeter.features.hr_offboarding_blocker_explain,
      en.aiMeter.features.hr_offboarding_blocker_explain,
    ];
    for (const s of texts) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/[<>]/);
    }
  });
});
