// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, privacy-lock rendering, and i18n parity tests for HR Stage 8D panels (#5425).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrOffboardingChecklistView,
  HrOneOnOneListResult,
  HrPulseSurveyView,
  HrSelfPulseSurveyView,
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
        offboarding: {
          bootstrap: vi.fn(),
          addTask: vi.fn(),
          updateTask: vi.fn(),
          revokeAccess: vi.fn(),
          completeTermination: vi.fn(),
          pdf: vi.fn(),
          clearanceRemind: vi.fn(),
          syncFinalSettlement: vi.fn(),
        },
        oneOnOne: {
          create: vi.fn(),
          update: vi.fn(),
          draftSummary: vi.fn(),
        },
        pulse: {
          create: vi.fn(),
          updateStatus: vi.fn(),
          themeSummary: vi.fn(),
        },
        self: {
          pulse: {
            submit: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrOffboardingPanel, HrOneOnOnePanel, HrPulseAdminPanel, HrSelfPulseCard } = await import(
  '../src/components/hr-stage8d-panels.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

beforeEach(() => {
  cache.current.clear();
  setActiveLocale('vi');
});

describe('HR Stage 8D UI panels (#5425)', () => {
  it('renders HrOffboardingPanel with settlement figures, asset warning badge, and human confirmation controls', () => {
    const empId = '00000000-0000-7000-8000-000000000101';
    const checklist: HrOffboardingChecklistView = {
      employeeId: empId,
      legalEntityId: '00000000-0000-7000-8000-000000000001',
      displayName: 'Nguyễn Minh Khôi',
      jobTitle: 'Kỹ sư Phần mềm',
      departmentName: 'Phòng Kỹ thuật',
      employeeStatus: 'active',
      endedOn: null,
      linkedUserId: '00000000-0000-7000-8000-000000000201',
      linkedMemberName: 'Nguyễn Minh Khôi',
      unreturnedAssetsCount: 1,
      assets: [
        {
          id: '00000000-0000-7000-8000-000000000301',
          assetCode: 'TS-01',
          assetName: 'MacBook Pro 14',
          status: 'assigned',
          handedOverOn: '2025-01-10',
          returnedOn: null,
        },
      ],
      tasks: [
        {
          id: '00000000-0000-7000-8000-000000000401',
          employeeId: empId,
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          title: 'Thu hồi tài sản: TS-01 - MacBook Pro 14',
          category: 'asset',
          status: 'pending',
          linkedAssetId: '00000000-0000-7000-8000-000000000301',
          linkedAssetLabel: 'TS-01 - MacBook Pro 14',
          linkedAssetStatus: 'assigned',
          settlementAmount: null,
          dueOn: '2026-12-31',
          note: null,
          completedBy: null,
          completedAt: null,
          createdBy: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      pendingTasksCount: 1,
      completedOrWaivedCount: 0,
      settlement: {
        asOfDate: '2026-12-31',
        hireDate: '2024-01-01',
        unusedLeaveDays: '5',
        dailyBaseWage: '692307.69',
        estimatedLeavePayoutAmount: '3461538',
        severanceEligible: true,
        severanceReason: 'eligible',
        severanceAmount: '9000000',
        totalEstimatedSettlementAmount: '12461538',
      },
      preExitReadiness: {
        unreturnedAssetsCount: 1,
        pendingLeaveRequestsCount: 0,
        pendingAttendanceCorrectionsCount: 0,
        unconfirmedTimesheetsCount: 0,
        openSalaryAdvancesCount: 0,
        openSalaryAdvanceAmount: '0',
        blockingItemsCount: 1,
        draftPayroll: null,
      },
      readyToCompleteTermination: false,
    };

    cache.current.setQueryData(
      ['hr', 'offboarding', 'checklist', { employeeId: empId, endedOn: '2026-12-31' }],
      checklist,
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrOffboardingPanel employeeId={empId} defaultEndedOn="2026-12-31" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('hr-offboarding-panel');
    expect(html).toContain('hr-offboarding-assets-warning');
    expect(html).toContain('hr-offboarding-access-box');
    expect(html).toContain('hr-offboarding-complete-box');
    expect(html).toContain('MacBook Pro 14');
  });

  it('enforces pulse < 5 privacy lock in HrPulseAdminPanel and renders unlocked aggregate at >= 5 responses', () => {
    const surveys: HrPulseSurveyView[] = [
      {
        id: '00000000-0000-7000-8000-000000000501',
        legalEntityId: '00000000-0000-7000-8000-000000000001',
        title: 'Khảo sát Quý 3 (4 phản hồi)',
        quarter: '2026-Q3',
        questionPrompt: null,
        departmentId: null,
        departmentName: null,
        status: 'open',
        opensOn: '2026-09-01',
        closesOn: '2026-09-30',
        closedAt: null,
        createdBy: null,
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-01T00:00:00.000Z',
        aggregate: {
          surveyId: '00000000-0000-7000-8000-000000000501',
          responseCount: 4,
          minThreshold: 5,
          privacyLocked: true,
          promotersCount: null,
          passivesCount: null,
          detractorsCount: null,
          enpsScore: null,
          averageScore: null,
          anonymizedComments: [],
        },
      },
      {
        id: '00000000-0000-7000-8000-000000000502',
        legalEntityId: '00000000-0000-7000-8000-000000000001',
        title: 'Khảo sát Quý 4 (6 phản hồi)',
        quarter: '2026-Q4',
        questionPrompt: null,
        departmentId: null,
        departmentName: null,
        status: 'closed',
        opensOn: '2026-12-01',
        closesOn: '2026-12-31',
        closedAt: '2026-12-31T10:00:00.000Z',
        createdBy: null,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        aggregate: {
          surveyId: '00000000-0000-7000-8000-000000000502',
          responseCount: 6,
          minThreshold: 5,
          privacyLocked: false,
          promotersCount: 4,
          passivesCount: 1,
          detractorsCount: 1,
          enpsScore: '50',
          averageScore: '8.5',
          anonymizedComments: ['Môi trường làm việc hỗ trợ tốt'],
        },
      },
    ];

    cache.current.setQueryData(['hr', 'pulse', 'list', { status: 'all' }], surveys);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPulseAdminPanel />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('hr-pulse-privacy-locked');
    expect(html).toContain('4/5');
    expect(html).toContain('hr-pulse-unlocked-results');
    expect(html).toContain('Môi trường làm việc hỗ trợ tốt');
  });

  it('renders HrOneOnOnePanel and HrSelfPulseCard with 44px mobile touch targets and full vi/en parity', () => {
    const oneOnOneData: HrOneOnOneListResult = {
      selfEmployeeId: '00000000-0000-7000-8000-000000000101',
      canAuthorManagerNotes: false,
      participants: [
        {
          id: '00000000-0000-7000-8000-000000000101',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          departmentId: null,
          departmentName: 'Phòng Sản phẩm',
          managerUserId: null,
          displayName: 'Trần Thu Hà',
          jobTitle: 'Product Designer',
          status: 'active',
        },
      ],
      objectives: [],
      notes: [
        {
          id: '00000000-0000-7000-8000-000000000601',
          employeeId: '00000000-0000-7000-8000-000000000101',
          employeeName: 'Trần Thu Hà',
          departmentName: 'Phòng Sản phẩm',
          legalEntityId: '00000000-0000-7000-8000-000000000001',
          managerMemberId: '00000000-0000-7000-8000-000000000202',
          managerName: 'Lê Hoàng Nam',
          okrObjectiveId: null,
          okrObjectiveTitle: 'Tăng tỷ lệ hoàn thành thiết kế đúng hạn',
          okrObjectiveProgressPct: '75',
          quarter: '2026-Q4',
          noteDate: '2026-12-01',
          summary: 'Tiến độ thiết kế ổn định, cần chốt sớm bộ quy chuẩn biểu mẫu.',
          actionItems: 'Hoàn thiện tài liệu hướng dẫn trước thứ Sáu.',
          employeeReflection: 'Mong muốn phối hợp sớm hơn với nhóm kỹ thuật.',
          canEditSummary: false,
          canEditReflection: true,
          createdBy: '00000000-0000-7000-8000-000000000202',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
    };

    const selfSurveys: HrSelfPulseSurveyView[] = [
      {
        id: '00000000-0000-7000-8000-000000000701',
        legalEntityId: '00000000-0000-7000-8000-000000000001',
        title: 'Khảo sát gắn kết cuối năm',
        quarter: '2026-Q4',
        questionPrompt: null,
        departmentId: null,
        departmentName: null,
        status: 'open',
        opensOn: '2026-12-01',
        closesOn: '2026-12-31',
        closedAt: null,
        hasSubmitted: false,
        submittedAt: null,
        responseCount: 2,
        minThreshold: 5,
        privacyLocked: true,
      },
    ];

    cache.current.setQueryData(['hr', 'oneOnOne', 'list', {}], oneOnOneData);
    cache.current.setQueryData(['hr', 'self', 'pulse', 'list', {}], selfSurveys);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <div>
            <HrOneOnOnePanel mode="self" />
            <HrSelfPulseCard />
          </div>
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('hr-one-on-one-panel-self');
    expect(html).toContain('Tăng tỷ lệ hoàn thành thiết kế đúng hạn (75%)');
    expect(html).toContain('hr-self-pulse-score-10');
    expect(html).toContain('min-h-11 min-w-11');

    // Verify full key parity and zero em-dashes in hrStage8d messages across vi and en.
    expect(Object.keys(viMessages.hrStage8d)).toEqual(Object.keys(en.hrStage8d));
    expect(JSON.stringify(viMessages.hrStage8d)).not.toMatch(/[\u2013\u2014]/u);
    expect(JSON.stringify(en.hrStage8d)).not.toMatch(/[\u2013\u2014]/u);
  });
});
