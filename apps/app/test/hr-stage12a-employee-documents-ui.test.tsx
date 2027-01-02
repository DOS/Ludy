// SPDX-License-Identifier: AGPL-3.0-only
// UI SSR, accessibility, mobile >=44px target, aiStates parity, and i18n checks for Stage 12A (#6670, S12-1).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_EMPLOYEE_DOCUMENT_AI_STATES,
  HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
  HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS,
  type HrEmployeeDocumentAiState,
  type HrEmployeeDocumentChecklistResult,
  type HrEmployeeDocumentChecklistSummaryResult,
  type HrEmployeeDocumentListResult,
  type HrEmployeeSummary,
  type HrSelfEmployeeDocumentListResult,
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
        employeeDocuments: {
          upsert: vi.fn(),
          verify: vi.fn(),
          revoke: vi.fn(),
          checklistSummary: vi.fn(),
        },
        self: {
          employeeDocuments: {
            submit: vi.fn(),
          },
        },
      },
    },
    uploadFiles: vi.fn(),
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const {
  HrEmployeeDocumentsWorkspace,
  HrEmployeeDocumentsPanel,
  HrSelfEmployeeDocumentsCard,
  defaultSelfDocumentKind,
  resolveSelfDocumentIsGlobal,
} = await import('../src/components/hr-employee-documents-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000002001';
const LE_ID = '00000000-0000-7000-8000-000000002002';
const DOC_ID_1 = '00000000-0000-7000-8000-000000002003';
const DOC_ID_2 = '00000000-0000-7000-8000-000000002004';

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
    departmentName: 'Nhân sự',
    displayName: 'Trần Thị Lan',
    jobTitle: 'Chuyên viên nhân sự',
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

const SAMPLE_LIST: HrEmployeeDocumentListResult = {
  todayVn: '2026-12-05',
  items: [
    {
      id: DOC_ID_1,
      employeeId: EMP_ID,
      employeeName: 'Trần Thị Lan',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Nhân sự',
      uploadedBy: null,
      documentKind: 'health_check',
      title: 'Giấy khám sức khỏe 2026',
      fileId: null,
      issuer: 'Bệnh viện Hoàn Mỹ',
      issuedOn: '2026-01-05',
      expiresOn: '2026-12-20',
      status: 'valid',
      expiryState: 'expiring_soon',
      daysRemaining: 15,
      notes: null,
      reviewedBy: null,
      reviewedByName: null,
      reviewedAt: null,
      erasedAt: null,
      createdAt: '2026-01-05T00:00:00.000Z',
      updatedAt: '2026-01-05T00:00:00.000Z',
    },
    {
      id: DOC_ID_2,
      employeeId: EMP_ID,
      employeeName: 'Trần Thị Lan',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Nhân sự',
      uploadedBy: null,
      documentKind: 'tax_commitment_08',
      title: 'Cam kết 08/CK-TNCN',
      fileId: null,
      issuer: null,
      issuedOn: '2026-12-01',
      expiresOn: null,
      status: 'pending_review',
      expiryState: 'pending_review',
      daysRemaining: null,
      notes: null,
      reviewedBy: null,
      reviewedByName: null,
      reviewedAt: null,
      erasedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ],
  counts: {
    total: 2,
    valid: 1,
    pendingReview: 1,
    expiring30d: 1,
    expiring60d: 1,
    expired: 0,
    revoked: 0,
  },
};

const SAMPLE_CHECKLIST: HrEmployeeDocumentChecklistResult = {
  todayVn: '2026-12-05',
  mandatoryKinds: [...HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS],
  employees: [
    {
      employeeId: EMP_ID,
      employeeName: 'Trần Thị Lan',
      legalEntityId: LE_ID,
      departmentName: 'Nhân sự',
      completedCount: 1,
      totalMandatory: 4,
      missingKinds: ['cccd_id', 'degree_certificate'],
      pendingReviewKinds: ['tax_commitment_08'],
      expiredKinds: [],
      items: [
        { documentKind: 'cccd_id', state: 'missing', documentId: null, expiresOn: null },
        { documentKind: 'degree_certificate', state: 'missing', documentId: null, expiresOn: null },
        { documentKind: 'health_check', state: 'valid', documentId: DOC_ID_1, expiresOn: '2026-12-20' },
        { documentKind: 'tax_commitment_08', state: 'pending_review', documentId: DOC_ID_2, expiresOn: null },
      ],
    },
  ],
  counts: {
    totalEmployees: 1,
    completeEmployees: 0,
    missingAnyEmployees: 1,
    missingTax08Count: 1,
    missingHealthCheckCount: 0,
    missingCccdCount: 1,
    missingDegreeCount: 1,
    pendingReviewCount: 1,
    expiring30dCount: 1,
    expiring60dCount: 1,
    expiredCount: 0,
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

describe('HR Stage 12A employee document vault UI (#6670)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders HrEmployeeDocumentsWorkspace across all aiStates in vi and en with >=44px targets and checklist', () => {
    cache.current.setQueryData(['hr', 'employeeDocuments', 'list', { status: 'all' }], SAMPLE_LIST);
    cache.current.setQueryData(['hr', 'employeeDocuments', 'checklist', {}], SAMPLE_CHECKLIST);

    for (const status of HR_EMPLOYEE_DOCUMENT_AI_STATES) {
      const summary: HrEmployeeDocumentChecklistSummaryResult = {
        status,
        tainted: true,
        summary: 'Tóm tắt hồ sơ tài liệu nhân sự.',
        checklist: ['Nhắc E1 bổ sung CCCD và cam kết 08/CK-TNCN.'],
        deterministicSummary: 'Báo cáo số liệu gốc.',
        deterministicChecklist: ['Bổ sung CCCD.'],
        counts: {
          totalEmployees: 1,
          completeEmployees: 0,
          missingAnyEmployees: 1,
          pendingReviewCount: 1,
          expiring30dCount: 1,
          expiring60dCount: 1,
          expiredCount: 0,
        },
      };

      for (const locale of ['vi', 'en'] as const) {
        const html = wrap(
          <HrEmployeeDocumentsWorkspace
            employees={EMPLOYEES}
            entities={ENTITIES}
            initialSummaryResult={summary}
          />,
          locale,
        );
        expect(html).toContain('data-testid="hr-employee-documents-workspace"');
        expect(html).toContain('data-testid="hr-doc-checklist-matrix"');
        expect(html).toContain('data-testid="hr-doc-ly-summary"');
        expect(html).toContain('aria-pressed="true"');
        expect(html).toContain('aria-pressed="false"');
        expect(html).toContain('max-md:min-h-11');
        expect(html).not.toMatch(/[\u2013\u2014]/u);

        if (status !== 'used') {
          const expectedBadge =
            locale === 'vi'
              ? viMessages.hrEmployees.documents.aiStates[status as HrEmployeeDocumentAiState]
              : en.hrEmployees.documents.aiStates[status as HrEmployeeDocumentAiState];
          expect(html).toContain(expectedBadge);
        }
      }
    }
  });

  it('renders HrEmployeeDocumentsPanel and HrSelfEmployeeDocumentsCard cleanly in vi and en', () => {
    cache.current.setQueryData(
      ['hr', 'employeeDocuments', 'list', { employeeId: EMP_ID, status: 'all' }],
      SAMPLE_LIST,
    );
    cache.current.setQueryData(
      ['hr', 'employeeDocuments', 'checklist', { employeeId: EMP_ID }],
      SAMPLE_CHECKLIST,
    );
    const selfList: HrSelfEmployeeDocumentListResult = {
      todayVn: '2026-12-05',
      employeeId: EMP_ID,
      mandatoryKinds: [...HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS],
      checklist: SAMPLE_CHECKLIST.employees[0]!.items,
      items: SAMPLE_LIST.items.map((i) => ({
        id: i.id,
        documentKind: i.documentKind,
        title: i.title,
        fileId: i.fileId,
        issuer: i.issuer,
        issuedOn: i.issuedOn,
        expiresOn: i.expiresOn,
        status: i.status,
        expiryState: i.expiryState,
        daysRemaining: i.daysRemaining,
        notes: i.notes,
        reviewedAt: i.reviewedAt,
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
      })),
      counts: { total: 2, valid: 1, pendingReview: 1, expiringSoon: 1, expired: 0 },
    };
    cache.current.setQueryData(['hr', 'self', 'employeeDocuments', 'list', {}], selfList);

    for (const locale of ['vi', 'en'] as const) {
      const empHtml = wrap(<HrEmployeeDocumentsPanel employeeId={EMP_ID} active={true} />, locale);
      expect(empHtml).toContain('data-testid="hr-employee-documents-panel"');
      expect(empHtml).toContain('data-testid="hr-emp-doc-checklist"');
      expect(empHtml).toContain('max-md:min-h-11');

      const selfHtml = wrap(<HrSelfEmployeeDocumentsCard />, locale);
      expect(selfHtml).toContain('data-testid="hr-my-documents"');
      expect(selfHtml).toContain('data-testid="hr-my-doc-checklist"');
      expect(selfHtml).toContain('max-md:min-h-11');
    }
  });

  it('uses pack-aware default documentKind and pack-neutral placeholder on self-upload form (#14425)', () => {
    expect(resolveSelfDocumentIsGlobal(true, HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe(true);
    expect(resolveSelfDocumentIsGlobal(false, HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe(false);
    expect(resolveSelfDocumentIsGlobal(undefined, HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe(true);
    expect(resolveSelfDocumentIsGlobal(undefined, HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe(false);
    expect(resolveSelfDocumentIsGlobal(undefined, undefined)).toBeUndefined();

    expect(defaultSelfDocumentKind(true)).toBe('degree_certificate');
    expect(defaultSelfDocumentKind(true, HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe('degree_certificate');
    expect(defaultSelfDocumentKind(undefined, undefined)).toBe('degree_certificate');
    expect(defaultSelfDocumentKind(false, HR_MANDATORY_ONBOARDING_DOCUMENT_KINDS)).toBe('tax_commitment_08');

    const globalSelfList: HrSelfEmployeeDocumentListResult = {
      todayVn: '2026-12-05',
      employeeId: EMP_ID,
      mandatoryKinds: [...HR_GLOBAL_MANDATORY_ONBOARDING_DOCUMENT_KINDS],
      checklist: [
        { documentKind: 'degree_certificate', state: 'missing', documentId: null, expiresOn: null },
        { documentKind: 'health_check', state: 'missing', documentId: null, expiresOn: null },
      ],
      items: [],
      counts: { total: 0, valid: 0, pendingReview: 0, expiringSoon: 0, expired: 0 },
    };

    for (const locale of ['vi', 'en'] as const) {
      cache.current.clear();
      cache.current.setQueryData(['hr', 'self', 'employeeDocuments', 'list', {}], globalSelfList);
      const expectedGlobalPlaceholder =
        locale === 'vi'
          ? viMessages.hrMy.documents.titlePlaceholderGlobal
          : en.hrMy.documents.titlePlaceholderGlobal;
      const expectedVnPlaceholder =
        locale === 'vi'
          ? viMessages.hrMy.documents.titlePlaceholder
          : en.hrMy.documents.titlePlaceholder;

      const globalHtml = wrap(<HrSelfEmployeeDocumentsCard initialUploadOpen={true} />, locale);
      expect(globalHtml).toContain('value="degree_certificate" selected=""');
      expect(globalHtml).not.toContain('value="tax_commitment_08" selected=""');
      expect(globalHtml).toContain(`placeholder="${expectedGlobalPlaceholder}"`);
      expect(globalHtml).not.toContain('08/CK-TNCN"');

      // Unresolved pack (no prop, empty cache) uses safe universal fallback and never flashes VN-only copy.
      cache.current.clear();
      const loadingHtml = wrap(<HrSelfEmployeeDocumentsCard initialUploadOpen={true} />, locale);
      expect(loadingHtml).toContain('value="degree_certificate" selected=""');
      expect(loadingHtml).not.toContain('value="tax_commitment_08" selected=""');
      expect(loadingHtml).toContain(`placeholder="${expectedGlobalPlaceholder}"`);
      expect(loadingHtml).not.toContain('08/CK-TNCN"');

      // Explicit global prop also works before list data loads.
      const explicitGlobalHtml = wrap(
        <HrSelfEmployeeDocumentsCard isGlobalOrg={true} initialUploadOpen={true} />,
        locale,
      );
      expect(explicitGlobalHtml).toContain('value="degree_certificate" selected=""');
      expect(explicitGlobalHtml).not.toContain('value="tax_commitment_08" selected=""');
      expect(explicitGlobalHtml).toContain(`placeholder="${expectedGlobalPlaceholder}"`);
      expect(explicitGlobalHtml).not.toContain('08/CK-TNCN"');

      const vnHtml = wrap(
        <HrSelfEmployeeDocumentsCard isGlobalOrg={false} initialUploadOpen={true} />,
        locale,
      );
      expect(vnHtml).toContain('value="tax_commitment_08" selected=""');
      expect(vnHtml).toContain(`placeholder="${expectedVnPlaceholder}"`);
    }
  });
});
