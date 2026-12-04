// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n tests for HR Stage 10B (#6406, S10-2): salary advance cap policy preview,
// multi-run installment schedule, reason toggles (`aria-pressed`), all 7 `aiStates` in VI & EN under I18nProvider,
// Ly salary_advance chat draft prefill, and manager cap settings + queue indicators.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  HrAdvanceRequestView,
  HrSalaryAdvanceAiState,
  HrSelfAdvanceListResult,
  HrSelfAdvancePreviewResult,
  HrSelfAdvanceSummaryResult,
  HrSelfRequestDraftResult,
  HrSelfTripListResult,
} from '@ludy/kernel-contract';
import { HR_SALARY_ADVANCE_AI_STATES } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...rest }: { children: React.ReactNode }) => <a {...rest}>{children}</a>,
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'projects'] }),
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
        self: {
          salaryAdvance: { submit: vi.fn(), cancel: vi.fn(), summary: vi.fn() },
          businessTrips: { submit: vi.fn(), cancel: vi.fn() },
          requestDraft: vi.fn(),
          policyQa: vi.fn(),
        },
        salaryAdvances: {
          approveL1: vi.fn(),
          approveFinal: vi.fn(),
          reject: vi.fn(),
          settings: { set: vi.fn() },
        },
        businessTrips: { approveL1: vi.fn(), approveFinal: vi.fn(), reject: vi.fn() },
      },
    },
    queryClient: cache.current,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrSelfAdvanceTripCards, HrStage6bApprovalQueues } = await import('../src/components/hr-stage6b-cards.tsx');
const { HrSelfCoworkerCard } = await import('../src/components/hr-self-coworker-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000000901';
const LE_ID = '00000000-0000-7000-8000-000000000902';
const DEPT_ID = '00000000-0000-7000-8000-000000000903';

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

const samplePreview: HrSelfAdvancePreviewResult = {
  month: '2026-04',
  employeeId: EMP_ID,
  baseWage: '10000000',
  payBasis: 'monthly',
  monthlySalaryBasis: '10000000',
  capPolicyPercent: '50',
  capMode: 'warn',
  statutoryMaxAmount: '5000000',
  earnedDays: '13',
  standardWorkingDays: '26',
  earnedSalaryEstimate: '5000000',
  activeUnOffsetBalance: '1000000',
  requestedAmount: '4500000',
  projectedTotalExposure: '5500000',
  remainingCapHeadroom: '4000000',
  exceedsStatutoryCap: true,
  exceedsEarnedWage: true,
  blockedByCap: false,
  payrollRunLocked: false,
  lockedInstallmentMonths: [],
  estimatedGross: '10000000',
  estimatedNetBeforeAdvance: '8950000',
  estimatedNetAfterFirstInstallment: '6700000',
  firstInstallmentAmount: '2250000',
  netBelowZero: false,
  installmentSchedule: [
    { installmentNo: 1, month: '2026-04', amount: '2250000' },
    { installmentNo: 2, month: '2026-05', amount: '2250000' },
  ],
};

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return leafKeys(value as Record<string, unknown>, path);
    }
    return [path];
  });
}

describe('HR Stage 10B UI & i18n (#6406, S10-2)', () => {
  it('maintains VI/EN key parity across Stage 10B namespaces, all 7 aiStates, and zero em/en dashes', () => {
    expect(leafKeys(viMessages.hrMy.stage6b)).toEqual(leafKeys(en.hrMy.stage6b));
    expect(leafKeys(viMessages.hrEmployees.stage6bQueues)).toEqual(leafKeys(en.hrEmployees.stage6bQueues));
    expect(leafKeys(viMessages.hrMy.coworker.draft)).toEqual(leafKeys(en.hrMy.coworker.draft));
    expect(leafKeys(viMessages.aiMeter.features)).toEqual(leafKeys(en.aiMeter.features));
    expect(Object.keys(viMessages.hrMy.stage6b.aiStates).sort()).toEqual([...HR_SALARY_ADVANCE_AI_STATES].sort());

    for (const bundle of [viMessages, en]) {
      const payload = JSON.stringify({
        stage6b: bundle.hrMy.stage6b,
        queues: bundle.hrEmployees.stage6bQueues,
        draft: bundle.hrMy.coworker.draft,
        aiFeature: bundle.aiMeter.features.hr_salary_advance_summary,
      });
      expect(payload).not.toContain('\u2014');
      expect(payload).not.toContain('\u2013');
    }
  });

  it('renders live cap preview, multi-run installments, aria-pressed toggles, and all 7 aiStates in both vi and en', () => {
    const emptySelfAdvances: HrSelfAdvanceListResult = {
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Thị Lan Canary',
      departmentId: DEPT_ID,
      lockedMonths: [],
      items: [
        {
          id: '00000000-0000-7000-8000-000000000910',
          legalEntityId: LE_ID,
          employeeId: EMP_ID,
          employeeName: 'Nguyễn Thị Lan Canary',
          departmentId: DEPT_ID,
          departmentName: 'Kỹ thuật',
          month: '2026-04',
          amount: '3000000',
          reason: 'Chia 2 kỳ',
          status: 'approved',
          l1ApproverUserId: null,
          l1ActedAt: null,
          finalActedBy: null,
          finalActedAt: null,
          decisionNote: null,
          payrollRunId: null,
          createdAt: '2026-04-01T08:00:00Z',
          updatedAt: '2026-04-01T08:00:00Z',
          canApproveL1: false,
          canApproveFinal: false,
          canCancel: false,
          installmentMonths: 2,
          advanceReasonKind: 'general',
          capPolicyPercent: '50',
          capWarning: true,
          capOverrideNote: null,
          installments: [
            { id: '00000000-0000-7000-8000-000000000911', installmentNo: 1, month: '2026-04', amount: '1500000', status: 'deducted', payrollRunId: null },
            { id: '00000000-0000-7000-8000-000000000912', installmentNo: 2, month: '2026-05', amount: '1500000', status: 'scheduled', payrollRunId: null },
          ],
        },
      ],
      l1Queue: [],
    };
    const emptySelfTrips: HrSelfTripListResult = {
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Thị Lan Canary',
      departmentId: DEPT_ID,
      items: [],
      l1Queue: [],
    };
    cache.current.setQueryData(['hr', 'self', 'salaryAdvance', 'list', { limit: 100 }], emptySelfAdvances);
    cache.current.setQueryData(['hr', 'self', 'businessTrips', 'list', { limit: 100 }], emptySelfTrips);

    const states: HrSalaryAdvanceAiState[] = [...HR_SALARY_ADVANCE_AI_STATES];
    for (const locale of ['vi', 'en'] as const) {
      for (const status of states) {
        const lySummary: HrSelfAdvanceSummaryResult = {
          status,
          tainted: true,
          summary: status === 'used' ? 'Ly summary for E1.' : null,
          deterministicSummary: 'Deterministic advance summary.',
          highlights: ['Highlight 1'],
        };
        const html = wrap(
          <HrSelfAdvanceTripCards
            linked={true}
            initialPreview={samplePreview}
            initialLySummary={lySummary}
          />,
          locale,
        );
        expect(html).toContain('data-testid="hr-self-advance-preview"');
        expect(html).toContain('data-testid="hr-self-advance-cap-warning"');
        expect(html).toContain('data-testid="hr-self-advance-schedule-row"');
        expect(html).toContain('aria-pressed="true"');
        expect(html).toContain('aria-pressed="false"');
        expect(html).toContain('data-testid="hr-self-advance-ly-summary"');
        expect(html).toContain('data-testid="hr-self-advance-ly-state"');
        expect(html).not.toContain('{finance}');
        if (status === 'used' || status === 'busy') {
          expect(html).toContain('Ly');
        }
      }
    }
  });

  it('renders salary_advance draft in HrSelfCoworkerCard and policy controls + installments in HrStage6bApprovalQueues', () => {
    const draftResult: HrSelfRequestDraftResult = {
      aiStatus: 'used',
      source: 'ai',
      tainted: true,
      draft: {
        kind: 'salary_advance',
        month: '2026-05',
        amount: '4000000',
        installmentMonths: 2,
        advanceReasonKind: 'civic_duty',
        reason: 'Nghỉ thực hiện nghĩa vụ công dân',
      },
    };
    const coworkerHtml = wrap(
      <HrSelfCoworkerCard
        linked={true}
        onApplyLeave={() => undefined}
        onApplyOvertime={() => undefined}
        onApplySalaryAdvance={() => undefined}
        initialDraftResult={draftResult}
      />,
      'vi',
    );
    expect(coworkerHtml).toContain('data-testid="hr-my-ly-draft-salary-advance"');
    expect(coworkerHtml).toContain('data-testid="hr-my-ly-civic-duty-chip"');
    expect(coworkerHtml).toContain('data-testid="hr-my-ly-apply-salary-advance"');

    const advQueueRow: HrAdvanceRequestView = {
      id: '00000000-0000-7000-8000-000000000920',
      legalEntityId: LE_ID,
      employeeId: EMP_ID,
      employeeName: 'Nguyễn Thị Lan Canary',
      departmentId: DEPT_ID,
      departmentName: 'Kỹ thuật',
      month: '2026-05',
      amount: '6000000',
      reason: 'Chi phí khẩn',
      status: 'pending_final',
      l1ApproverUserId: null,
      l1ActedAt: null,
      finalActedBy: null,
      finalActedAt: null,
      decisionNote: null,
      payrollRunId: null,
      createdAt: '2026-05-01T08:00:00Z',
      updatedAt: '2026-05-01T08:00:00Z',
      canApproveL1: false,
      canApproveFinal: true,
      canCancel: false,
      installmentMonths: 2,
      advanceReasonKind: 'general',
      capPolicyPercent: '50',
      capWarning: true,
      capOverrideNote: null,
      installments: [
        { id: '00000000-0000-7000-8000-000000000921', installmentNo: 1, month: '2026-05', amount: '3000000', status: 'scheduled', payrollRunId: null },
        { id: '00000000-0000-7000-8000-000000000922', installmentNo: 2, month: '2026-06', amount: '3000000', status: 'scheduled', payrollRunId: null },
      ],
    };
    cache.current.setQueryData(['hr', 'salaryAdvances', 'list', { limit: 100 }], [advQueueRow]);
    cache.current.setQueryData(['hr', 'businessTrips', 'list', { limit: 100 }], []);
    cache.current.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 120 }], []);

    const queuesHtml = wrap(
      <HrStage6bApprovalQueues initialAdvanceSettings={{ capPercent: '50', capMode: 'warn' }} />,
      'vi',
    );
    expect(queuesHtml).toContain('data-testid="hr-advance-policy-settings"');
    expect(queuesHtml).toContain('data-testid="hr-advance-queue-cap-warning"');
    expect(queuesHtml).toContain('min-h-11');
  });
});
