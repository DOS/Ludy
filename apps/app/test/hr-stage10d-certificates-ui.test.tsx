// SPDX-License-Identifier: AGPL-3.0-only
// UI SSR, accessibility, mobile >=44px target, aiStates parity, and i18n checks for Stage 10D (#6408, S10-4).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CERTIFICATE_AI_STATES,
  type HrCertificateAiState,
  type HrCertificateComplianceSummaryResult,
  type HrCertificateListResult,
  type HrEmployeeSummary,
  type HrSelfCertificateListResult,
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
        certificates: {
          create: vi.fn(),
          update: vi.fn(),
          renew: vi.fn(),
          revoke: vi.fn(),
          complianceSummary: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    uploadFiles: vi.fn(),
    fetchFile: vi.fn(),
  };
});

const {
  HrCertificatesWorkspace,
  HrEmployeeCertificatesPanel,
  HrSelfCertificatesCard,
} = await import('../src/components/hr-certificates-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000001001';
const LE_ID = '00000000-0000-7000-8000-000000001002';
const CERT_ID_1 = '00000000-0000-7000-8000-000000001003';
const CERT_ID_2 = '00000000-0000-7000-8000-000000001004';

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

const SAMPLE_LIST: HrCertificateListResult = {
  todayVn: '2026-12-04',
  items: [
    {
      id: CERT_ID_1,
      employeeId: EMP_ID,
      employeeName: 'Phạm Văn Hùng',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Vận hành',
      category: 'safety_atld',
      recordKind: 'certificate',
      skillArea: null,
      proficiencyLevel: null,
      trainingHours: null,
      completionStatus: 'completed',
      isMandatory: true,
      fileId: null,
      title: 'Chứng chỉ An toàn lao động nhóm 3',
      issuer: 'Sở LĐTBXH',
      certificateNo: 'ATLD-2026-01',
      issuedOn: '2025-12-04',
      expiresOn: '2026-12-04',
      renewalReminderDays: 30,
      note: 'Bắt buộc vận hành kho',
      status: 'valid',
      expiryState: 'expiring_soon',
      daysRemaining: 0,
      renewedFromId: null,
      revokedAt: null,
      revokeReason: null,
      createdBy: null,
      createdAt: '2025-12-04T00:00:00.000Z',
      updatedAt: '2025-12-04T00:00:00.000Z',
    },
    {
      id: CERT_ID_2,
      employeeId: EMP_ID,
      employeeName: 'Phạm Văn Hùng',
      employeeStatus: 'active',
      legalEntityId: LE_ID,
      departmentName: 'Vận hành',
      category: 'fire_pccc',
      recordKind: 'certificate',
      skillArea: null,
      proficiencyLevel: null,
      trainingHours: null,
      completionStatus: 'completed',
      isMandatory: true,
      fileId: null,
      title: 'Huấn luyện nghiệp vụ PCCC',
      issuer: 'Cảnh sát PCCC',
      certificateNo: 'PCCC-88',
      issuedOn: '2025-11-01',
      expiresOn: '2026-12-01',
      renewalReminderDays: 30,
      note: null,
      status: 'valid',
      expiryState: 'expired',
      daysRemaining: -3,
      renewedFromId: null,
      revokedAt: null,
      revokeReason: null,
      createdBy: null,
      createdAt: '2025-11-01T00:00:00.000Z',
      updatedAt: '2025-11-01T00:00:00.000Z',
    },
  ],
  counts: {
    total: 2,
    valid: 2,
    expiring30d: 1,
    expiring60d: 1,
    expired: 1,
    renewed: 0,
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

describe('HR Stage 10D training & certificates UI (#6408)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders HrCertificatesWorkspace across all aiStates in both vi and en with aria-pressed and >=44px targets', () => {
    cache.current.setQueryData(['hr', 'certificates', 'list', { status: 'valid' }], SAMPLE_LIST);

    for (const status of HR_CERTIFICATE_AI_STATES) {
      const summary: HrCertificateComplianceSummaryResult = {
        status,
        tainted: true,
        summary: 'Tóm tắt tình trạng chứng chỉ.',
        checklist: ['Gia hạn chứng chỉ PCCC quá hạn.'],
        deterministicSummary: 'Tóm tắt số liệu gốc.',
        deterministicChecklist: ['Gia hạn chứng chỉ PCCC quá hạn.'],
        counts: { activeEmployees: 1, expiredCount: 1, expiring30dCount: 1, expiring60dCount: 1 },
      };

      for (const locale of ['vi', 'en'] as const) {
        const html = wrap(
          <HrCertificatesWorkspace
            employees={EMPLOYEES}
            entities={ENTITIES}
            initialSummaryResult={summary}
          />,
          locale,
        );
        expect(html).toContain('data-testid="hr-certificates-workspace"');
        expect(html).toContain('data-testid="hr-cert-ly-summary"');
        expect(html).toContain('aria-pressed="true"');
        expect(html).toContain('aria-pressed="false"');
        expect(html).toContain('max-md:min-h-11');
        expect(html).not.toMatch(/[\u2013\u2014]/u);

        const expectedBadge =
          status === 'used'
            ? (locale === 'vi' ? 'Ly' : 'Ly')
            : (locale === 'vi'
                ? viMessages.hrEmployees.certificates.aiStates[status as HrCertificateAiState]
                : en.hrEmployees.certificates.aiStates[status as HrCertificateAiState]);
        expect(html).toContain(expectedBadge);
      }
    }
  });

  it('renders HrEmployeeCertificatesPanel and HrSelfCertificatesCard cleanly in vi and en', () => {
    cache.current.setQueryData(
      ['hr', 'certificates', 'list', { employeeId: EMP_ID, status: 'all' }],
      SAMPLE_LIST,
    );
    const selfList: HrSelfCertificateListResult = {
      todayVn: '2026-12-04',
      items: SAMPLE_LIST.items.map((item) => ({
        id: item.id,
        category: item.category,
        recordKind: item.recordKind,
        skillArea: item.skillArea,
        proficiencyLevel: item.proficiencyLevel,
        trainingHours: item.trainingHours,
        completionStatus: item.completionStatus,
        isMandatory: item.isMandatory,
        fileId: item.fileId,
        title: item.title,
        issuer: item.issuer,
        certificateNo: item.certificateNo,
        issuedOn: item.issuedOn,
        expiresOn: item.expiresOn,
        renewalReminderDays: item.renewalReminderDays,
        status: item.status,
        expiryState: item.expiryState,
        daysRemaining: item.daysRemaining,
      })),
      counts: { total: 2, valid: 2, expiringSoon: 1, expired: 1 },
    };
    cache.current.setQueryData(['hr', 'self', 'certificates', 'list', {}], selfList);

    for (const locale of ['vi', 'en'] as const) {
      const empHtml = wrap(<HrEmployeeCertificatesPanel employeeId={EMP_ID} active={true} />, locale);
      expect(empHtml).toContain('data-testid="hr-employee-certificates-panel"');
      expect(empHtml).toContain('Chứng chỉ An toàn lao động nhóm 3');
      expect(empHtml).toContain('data-testid="hr-emp-cert-revoke-btn"');
      expect(empHtml).not.toContain('data-testid="hr-emp-cert-revoke-confirm"');
      expect(empHtml).toContain('max-md:min-h-11');
      expect(empHtml).not.toMatch(/[\u2013\u2014]/u);

      const empConfirmHtml = wrap(
        <HrEmployeeCertificatesPanel employeeId={EMP_ID} active={true} initialConfirmRevokeId={CERT_ID_1} />,
        locale,
      );
      expect(empConfirmHtml).toContain('data-testid="hr-emp-cert-revoke-confirm"');
      expect(empConfirmHtml).toContain('data-testid="hr-emp-cert-revoke-cancel"');
      expect(empConfirmHtml).toContain('max-md:min-h-11');
      expect(empConfirmHtml).not.toMatch(/[\u2013\u2014]/u);

      const selfHtml = wrap(<HrSelfCertificatesCard />, locale);
      expect(selfHtml).toContain('data-testid="hr-my-certificates"');
      expect(selfHtml).toContain('Huấn luyện nghiệp vụ PCCC');
      expect(selfHtml).toContain('aria-pressed="true"');
      expect(selfHtml).toContain('max-md:min-h-11');
      expect(selfHtml).not.toMatch(/[\u2013\u2014]/u);
    }

    expect(Object.keys(viMessages.hrEmployees.certificates)).toEqual(
      Object.keys(en.hrEmployees.certificates),
    );
    expect(Object.keys(viMessages.hrEmployees.certificates.aiStates).sort()).toEqual(
      [...HR_CERTIFICATE_AI_STATES].sort(),
    );
    expect(Object.keys(viMessages.hrMy.certificates)).toEqual(Object.keys(en.hrMy.certificates));
  });
});
