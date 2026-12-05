// SPDX-License-Identifier: AGPL-3.0-only
// UI SSR, accessibility, mobile >=44px target, aiStates parity, and i18n checks for Stage 11D (#6516, S11-4).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_RECOGNITION_DISCIPLINE_AI_STATES,
  type HrEmployeeSummary,
  type HrRecognitionDisciplineAiState,
  type HrRecognitionDisciplineListResult,
  type HrRecognitionDisciplineSummaryResult,
  type HrSelfRecognitionDisciplineResult,
  type LegalEntity,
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
        recognitionDiscipline: {
          list: vi.fn(),
          create: vi.fn(),
          linkBonus: vi.fn(),
          expunge: vi.fn(),
          revoke: vi.fn(),
          summary: vi.fn(),
        },
        self: {
          recognitionDiscipline: {
            list: vi.fn(),
            submitKudos: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const {
  HrEmployeeRecognitionDisciplinePanel,
  HrRecognitionDisciplineWorkspace,
  HrSelfRecognitionDisciplineCard,
} = await import('../src/components/hr-recognition-discipline-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000002001';
const EMP_PEER_ID = '00000000-0000-7000-8000-000000002002';
const LE_ID = '00000000-0000-7000-8000-000000002003';
const REC_ID = '00000000-0000-7000-8000-000000002004';
const DISC_ID = '00000000-0000-7000-8000-000000002005';

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Công ty TNHH Ludy',
    kind: 'company',
    taxCode: '0312345678',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const EMPLOYEES: HrEmployeeSummary[] = [
  {
    id: EMP_ID,
    legalEntityId: LE_ID,
    departmentId: null,
    departmentName: 'Vận hành',
    displayName: 'Phạm Văn Hùng',
    jobTitle: 'Kỹ thuật viên kho',
    status: 'active',
    endedOn: null,
    isForeign: false,
    workPermitExempt: false,
    workPermitExpiresOn: null,
    hasWorkPermitNumber: false,
    hasIdentityNumber: false,
    hasAccountNumber: false,
    linkedUserId: null,
    linkedMemberName: null,
    contractAlerts: [],
    current: null,
  },
];

const SAMPLE_LIST: HrRecognitionDisciplineListResult = {
  todayVn: '2026-12-04',
  items: [
    {
      id: REC_ID,
      employeeId: EMP_ID,
      employeeName: 'Phạm Văn Hùng',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Vận hành',
      entryKind: 'recognition',
      disciplineForm: null,
      title: 'Khen thưởng dự án bàn giao đúng hạn',
      summary: 'Hoàn thành xuất sắc đợt kiểm kê Q4.',
      spotBonusAmount: '1500000.00',
      payrollAdjustmentId: '00000000-0000-7000-8000-000000002009',
      adjustmentMonth: '2026-12',
      adjustmentStatus: 'pending',
      adjustmentPayrollRunId: null,
      issuedOn: '2026-12-01',
      hearingHeldOn: null,
      hearingReference: null,
      expungedAfterOn: null,
      expungedAt: null,
      expungedBy: null,
      revokedAt: null,
      revokeReason: null,
      status: 'active',
      recordedBy: null,
      recordedByName: 'Chủ Doanh Nghiệp',
      daysUntilExpungement: null,
      expungementDueSoon: false,
      expungementEligible: false,
      proceduralWarnings: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: DISC_ID,
      employeeId: EMP_ID,
      employeeName: 'Phạm Văn Hùng',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Vận hành',
      entryKind: 'discipline',
      disciplineForm: 'khien_trach',
      title: 'Khiển trách tuân thủ quy trình kho',
      summary: null,
      spotBonusAmount: null,
      payrollAdjustmentId: null,
      adjustmentMonth: null,
      adjustmentStatus: null,
      adjustmentPayrollRunId: null,
      issuedOn: '2026-09-01',
      hearingHeldOn: null,
      hearingReference: null,
      expungedAfterOn: '2026-12-01',
      expungedAt: null,
      expungedBy: null,
      revokedAt: null,
      revokeReason: null,
      status: 'active',
      recordedBy: null,
      recordedByName: 'Quản Trị Nhân Sự',
      daysUntilExpungement: -3,
      expungementDueSoon: true,
      expungementEligible: true,
      proceduralWarnings: ['missing_hearing_date', 'missing_hearing_reference'],
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
    },
  ],
  counts: {
    total: 2,
    active: 2,
    recognition: 1,
    kudos: 0,
    discipline: 1,
    expungementDueSoon: 1,
    expunged: 0,
    revoked: 0,
  },
};

function wrap(ui: React.ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 11D recognition, kudos & labor discipline UI (#6516)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders HrRecognitionDisciplineWorkspace in both vi and en with aria-pressed, >=44px targets, and inline confirmation guard', () => {
    cache.current.setQueryData(
      ['hr', 'recognitionDiscipline', 'list', { status: 'all' }],
      SAMPLE_LIST,
    );

    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(
        <HrRecognitionDisciplineWorkspace employees={EMPLOYEES} entities={ENTITIES} />,
        locale,
      );
      expect(html).toContain('data-testid="hr-rd-workspace"');
      expect(html).toContain('Khen thưởng dự án bàn giao đúng hạn');
      expect(html).toContain('Khiển trách tuân thủ quy trình kho');
      expect(html).toContain('data-testid="hr-rd-expunge-btn"');
      expect(html).toContain('data-testid="hr-rd-expunge-ready-badge"');
      expect(html).toContain('data-testid="hr-rd-warnings"');
      expect(html).toContain('aria-pressed="true"');
      expect(html).toContain('aria-pressed="false"');
      expect(html).toContain('max-md:min-h-11');
      expect(html).not.toContain('data-testid="hr-rd-revoke-confirm-box"');
      expect(html).not.toMatch(/[\u2013\u2014]/u);

      const confirmHtml = wrap(
        <HrRecognitionDisciplineWorkspace
          employees={EMPLOYEES}
          entities={ENTITIES}
          initialConfirmRevokeId={REC_ID}
        />,
        locale,
      );
      expect(confirmHtml).toContain('data-testid="hr-rd-revoke-confirm-box"');
      expect(confirmHtml).toContain('data-testid="hr-rd-revoke-confirm"');
      expect(confirmHtml).toContain('data-testid="hr-rd-revoke-cancel"');
      expect(confirmHtml).toContain('max-md:min-h-11');
      expect(confirmHtml).not.toMatch(/[\u2013\u2014]/u);
    }
  });

  it('renders HrEmployeeRecognitionDisciplinePanel across all aiStates and HrSelfRecognitionDisciplineCard cleanly', () => {
    cache.current.setQueryData(
      ['hr', 'recognitionDiscipline', 'list', { employeeId: EMP_ID, status: 'all' }],
      SAMPLE_LIST,
    );
    const selfFeed: HrSelfRecognitionDisciplineResult = {
      todayVn: '2026-12-04',
      selfEmployeeId: EMP_ID,
      myRecords: [
        {
          id: DISC_ID,
          entryKind: 'discipline',
          disciplineForm: 'khien_trach',
          title: 'Khiển trách tuân thủ quy trình kho',
          summary: null,
          spotBonusAmount: null,
          adjustmentMonth: null,
          issuedOn: '2026-09-01',
          hearingHeldOn: '2026-08-30',
          expungedAfterOn: '2026-12-01',
          expungedAt: null,
          status: 'active',
          recordedByName: 'Quản Trị Nhân Sự',
          daysUntilExpungement: -3,
          createdAt: '2026-09-01T00:00:00.000Z',
        },
      ],
      kudosFeed: [
        {
          id: REC_ID,
          employeeId: EMP_PEER_ID,
          employeeName: 'Trần Văn Bình',
          departmentName: 'Kỹ thuật',
          title: 'Cảm ơn hỗ trợ bàn giao',
          summary: 'Hoàn thành kiểm thử nhanh chóng.',
          issuedOn: '2026-12-02',
          recordedByName: 'Phạm Văn Hùng',
          createdAt: '2026-12-02T00:00:00.000Z',
        },
      ],
      peerOptions: [
        {
          id: EMP_PEER_ID,
          displayName: 'Trần Văn Bình',
          departmentName: 'Kỹ thuật',
          jobTitle: 'Kỹ sư QA',
        },
      ],
    };
    cache.current.setQueryData(['hr', 'self', 'recognitionDiscipline', 'list', {}], selfFeed);

    for (const status of HR_RECOGNITION_DISCIPLINE_AI_STATES) {
      const summary: HrRecognitionDisciplineSummaryResult = {
        status,
        tainted: true,
        mode: 'discipline_checklist',
        summary: 'Kiểm tra thủ tục cho P1.',
        checklist: ['Điều 122: Kiểm tra biên bản họp.'],
        deterministicSummary: 'Kiểm tra số liệu gốc cho P1.',
        deterministicChecklist: ['Điều 122: Kiểm tra biên bản họp.'],
        expungedAfterOn: '2026-12-01',
      };

      for (const locale of ['vi', 'en'] as const) {
        const empHtml = wrap(
          <HrEmployeeRecognitionDisciplinePanel
            employeeId={EMP_ID}
            active={true}
            initialSummaryResult={summary}
          />,
          locale,
        );
        expect(empHtml).toContain('data-testid="hr-employee-rd-panel"');
        expect(empHtml).toContain('data-testid="hr-rd-ly-panel"');
        expect(empHtml).toContain('data-testid="hr-rd-ly-result"');
        expect(empHtml).toContain('max-md:min-h-11');
        expect(empHtml).not.toMatch(/[\u2013\u2014]/u);

        const expectedBadge =
          status === 'used'
            ? 'Ly'
            : (locale === 'vi'
                ? viMessages.hrEmployees.recognitionDiscipline.aiStates[status as HrRecognitionDisciplineAiState]
                : en.hrEmployees.recognitionDiscipline.aiStates[status as HrRecognitionDisciplineAiState]);
        expect(empHtml).toContain(expectedBadge);
      }
    }

    for (const locale of ['vi', 'en'] as const) {
      const selfHtml = wrap(<HrSelfRecognitionDisciplineCard />, locale);
      expect(selfHtml).toContain('data-testid="hr-my-recognition-discipline"');
      expect(selfHtml).toContain('Khiển trách tuân thủ quy trình kho');
      expect(selfHtml).toContain('Cảm ơn hỗ trợ bàn giao');
      expect(selfHtml).toContain('max-md:min-h-11');
      expect(selfHtml).not.toMatch(/[\u2013\u2014]/u);
    }

    expect(Object.keys(viMessages.hrEmployees.recognitionDiscipline)).toEqual(
      Object.keys(en.hrEmployees.recognitionDiscipline),
    );
    expect(Object.keys(viMessages.hrEmployees.recognitionDiscipline.aiStates).sort()).toEqual(
      [...HR_RECOGNITION_DISCIPLINE_AI_STATES].sort(),
    );
    expect(Object.keys(viMessages.hrMy.recognitionDiscipline)).toEqual(
      Object.keys(en.hrMy.recognitionDiscipline),
    );
  });
});
