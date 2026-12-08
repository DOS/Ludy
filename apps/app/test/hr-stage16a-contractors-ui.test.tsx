// SPDX-License-Identifier: AGPL-3.0-only
// UI & i18n tests for Stage 16A (#7406): CTV/freelancer directory, MFA-gated SubjectVault reveal,
// 08/CK-TNCN commitments, PDPL erasure panel, 2-tab switcher in HrPayrollContent, and VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrContractorDetail, HrContractorSummary, LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { formatDate } from '../src/lib/format.ts';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  const qc = new QueryClient();
  const makeOrpcProxy = (path: readonly string[] = []): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: async () => null,
          });
        }
        if (prop === 'key') {
          return () => [...path];
        }
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    queryClient: qc,
    orpc: makeOrpcProxy(),
    client: {},
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
  };
});

const { HrContractorsWorkspace } = await import('../src/components/hr-contractors-workspace.tsx');
const { HrPayrollContent } = await import('../src/routes/hr-payroll.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { queryClient } = await import('../src/lib/api.ts');

const ENTITIES: LegalEntity[] = [
  {
    id: '00000000-0000-7000-8000-000000000001',
    name: 'Cong ty TNHH Ludy Viet Nam',
    taxCode: '0312345678',
    kind: 'company',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const SAMPLE_SUMMARY: HrContractorSummary = {
  id: '00000000-0000-7000-8000-000000000101',
  legalEntityId: ENTITIES[0]!.id,
  displayName: 'Le Thi Thanh Mai',
  residencyStatus: 'resident',
  serviceCategory: 'Thiet ke UI/UX',
  email: 'mai@example.test',
  phone: '0901234567',
  bankCode: 'VCB',
  bankAccountMasked: '****',
  hasNationalId: true,
  hasTaxCode: true,
  hasBankAccount: true,
  status: 'active',
  endedOn: null,
  erased: false,
  erasedAt: null,
  notes: 'CTV thiet ke san pham',
  activeCommitmentYears: [2026],
  latestPayoutDate: null,
  retentionUntil: null,
  createdAt: '2026-01-10T00:00:00.000Z',
};

const SAMPLE_DETAIL: HrContractorDetail = {
  ...SAMPLE_SUMMARY,
  nationalId: '079092000001',
  taxCode: '8234567890',
  bankAccount: '0071001234567',
  commitments: [
    {
      id: '00000000-0000-7000-8000-000000000201',
      contractorId: SAMPLE_SUMMARY.id,
      taxYear: 2026,
      commitmentCode: '08/CK-TNCN',
      signedOn: '2026-01-15',
      estimatedAnnualIncomeBelowThreshold: true,
      status: 'active',
      revokedAt: null,
      notes: 'Cam ket dau nam 2026',
      createdAt: '2026-01-15T00:00:00.000Z',
    },
  ],
};

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 16A contractor directory & 08/CK-TNCN UI (#7406)', () => {
  it('has complete vi/en parity for hrPayroll.tabs, hrPayroll.contractors, and HR_CONTRACTOR_* kernelErrors', () => {
    const viTabsKeys = Object.keys(viMessages.hrPayroll.tabs).sort();
    const enTabsKeys = Object.keys(en.hrPayroll.tabs).sort();
    expect(viTabsKeys).toEqual(enTabsKeys);

    const viContractorKeys = Object.keys(viMessages.hrPayroll.contractors).sort();
    const enContractorKeys = Object.keys(en.hrPayroll.contractors).sort();
    expect(viContractorKeys).toEqual(enContractorKeys);

    const requiredErrorCodes = [
      'HR_CONTRACTOR_NOT_FOUND',
      'HR_CONTRACTOR_ERASED',
      'HR_CONTRACTOR_ENDED',
      'HR_CONTRACTOR_HAS_ACTIVE_COMMITMENT',
      'HR_CONTRACTOR_NOT_ENDED',
      'HR_CONTRACTOR_COMMITMENT_RESIDENT_ONLY',
      'HR_CONTRACTOR_COMMITMENT_TAX_CODE_REQUIRED',
      'HR_CONTRACTOR_COMMITMENT_NOT_FOUND',
      'HR_CONTRACTOR_COMMITMENT_REVOKED',
    ] as const;
    for (const code of requiredErrorCodes) {
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('renders empty state, contractor directory list, MFA-revealed detail with 08/CK-TNCN, and 44px phone targets in vi and en', () => {
    queryClient.clear();
    queryClient.setQueryData(['org', 'get', null], { role: 'owner' });
    queryClient.setQueryData(['legalEntities', 'list', null], ENTITIES);
    queryClient.setQueryData(['hr', 'contractors', 'list', { status: 'active', limit: 100 }], []);

    const emptyVi = renderWithLocale('vi', <HrContractorsWorkspace />);
    expect(emptyVi).toContain('hr-contractors-workspace');
    expect(emptyVi).toContain('hr-contractor-add');
    expect(emptyVi).toContain('max-md:min-h-11');
    expect(emptyVi).toContain(viMessages.hrPayroll.contractors.emptyTitle);

    const emptyEn = renderWithLocale('en', <HrContractorsWorkspace />);
    expect(emptyEn).toContain(en.hrPayroll.contractors.emptyTitle);

    queryClient.setQueryData(['hr', 'contractors', 'list', { status: 'active', limit: 100 }], [SAMPLE_SUMMARY]);
    const detailHtml = renderWithLocale('vi', <HrContractorsWorkspace initialDetailOverride={SAMPLE_DETAIL} />);
    expect(detailHtml).toContain('Le Thi Thanh Mai');
    expect(detailHtml).toContain('08/CK-TNCN: 2026');
    expect(detailHtml).toContain('079092000001');
    expect(detailHtml).toContain('8234567890');
    expect(detailHtml).toContain('0071001234567');
    expect(detailHtml).toContain('hr-contractor-commitment-save');

    const endedSummary: HrContractorSummary = {
      ...SAMPLE_SUMMARY,
      status: 'ended',
      endedOn: '2015-01-01',
      retentionUntil: '2025-01-01',
    };
    queryClient.setQueryData(['hr', 'contractors', 'list', { status: 'active', limit: 100 }], [endedSummary]);
    const endedDetailHtml = renderWithLocale(
      'en',
      <HrContractorsWorkspace
        initialDetailOverride={{ ...SAMPLE_DETAIL, status: 'ended', endedOn: '2015-01-01', retentionUntil: '2025-01-01' }}
      />,
    );
    expect(endedDetailHtml).toContain('hr-contractor-erase');
    expect(endedDetailHtml).toContain(formatDate('2025-01-01', 'en'));
  });

  it('renders the 2-tab switcher (Monthly payroll / Contractors & seasonal) in HrPayrollContent', () => {
    queryClient.clear();
    queryClient.setQueryData(['hr', 'payroll', 'runs', 'list', { limit: 24 }], []);
    const viHtml = renderWithLocale('vi', <HrPayrollContent />);
    expect(viHtml).toContain('hr-payroll-tab-payroll');
    expect(viHtml).toContain('hr-payroll-tab-contractors');
    expect(viHtml).toContain(viMessages.hrPayroll.tabs.payroll);
    expect(viHtml.replaceAll('&amp;', '&')).toContain(viMessages.hrPayroll.tabs.contractors);

    const enHtml = renderWithLocale('en', <HrPayrollContent />);
    expect(enHtml).toContain(en.hrPayroll.tabs.payroll);
    expect(enHtml.replaceAll('&amp;', '&')).toContain(en.hrPayroll.tabs.contractors);
  });
});
