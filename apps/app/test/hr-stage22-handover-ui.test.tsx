// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 22 (S22-2, #8390): UI SSR & i18n parity tests for 1-click Offer & Pre-boarding handover.
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCandidateHirePreviewResult,
  HrCandidateView,
  HrDepartmentView,
  HrOpeningView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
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
        recruiting: {
          candidates: { hire: vi.fn() },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrHireHandoverPanel } = await import('../src/components/hr-hire-handover-panel.tsx');
const { HireCandidatePanel } = await import('../src/routes/hr-recruiting.tsx');

const ENTITY_ID = '00000000-0000-7000-8000-000000000001';
const DEPT_ID = '00000000-0000-7000-8000-000000000011';
const OPENING_ID = '00000000-0000-7000-8000-000000000021';
const CANDIDATE_ID = '00000000-0000-7000-8000-000000000031';
const OFFER_ID = '00000000-0000-7000-8000-000000000041';
const INVITE_ID = '00000000-0000-7000-8000-000000000051';
const NOW_ISO = '2026-11-16T08:00:00.000Z';

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

const sampleOpening: HrOpeningView = {
  id: OPENING_ID,
  legalEntityId: ENTITY_ID,
  departmentId: DEPT_ID,
  title: 'Kỹ sư Phần mềm',
  departmentName: 'Phòng Kỹ thuật',
  contractType: 'indefinite',
  region: 'I',
  payFunction: 'production',
  budgetMinWage: '18000000',
  budgetMaxWage: '26000000',
  requiredSkills: ['TypeScript'],
  publicEnabled: false,
  publicDescription: null,
  workLocation: null,
  status: 'open',
  closedAt: null,
  candidateCount: 1,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const sampleCandidate: HrCandidateView = {
  id: CANDIDATE_ID,
  legalEntityId: ENTITY_ID,
  openingId: OPENING_ID,
  openingTitle: 'Kỹ sư Phần mềm',
  departmentId: DEPT_ID,
  departmentName: 'Phòng Kỹ thuật',
  displayName: 'Nguyễn Văn An',
  email: 'an.handover@example.com',
  phone: '0900000099',
  stage: 'offer',
  source: 'direct',
  sourceChannel: null,
  referredByEmployeeId: null,
  referredByEmployeeName: null,
  appliedViaCareers: false,
  pdplConsentedAt: null,
  hasCv: false,
  cvFilename: null,
  cvSizeBytes: null,
  yearsExperience: 3,
  matchedSkills: ['TypeScript'],
  expectedWage: '20000000',
  agreedWage: '22000000',
  plannedStartOn: '2026-07-01',
  notes: null,
  interviewEventId: null,
  interviewStartsAt: null,
  interviewEndsAt: null,
  interviewerUserId: null,
  interviewerName: null,
  hiredEmployeeId: null,
  hiredAt: null,
  erasedAt: null,
  createdAt: NOW_ISO,
  updatedAt: NOW_ISO,
};

const sampleDepartment: HrDepartmentView = {
  id: DEPT_ID,
  legalEntityId: ENTITY_ID,
  name: 'Phòng Kỹ thuật',
  code: 'ENG',
  payFunction: 'production',
  managerUserId: null,
  managerName: null,
  archivedAt: null,
  activeEmployees: 3,
  activeBaseWageTotal: '60000000',
};

const samplePreview: HrCandidateHirePreviewResult = {
  candidateId: CANDIDATE_ID,
  legalEntityId: ENTITY_ID,
  acceptedOffer: {
    offerId: OFFER_ID,
    status: 'accepted',
    jobTitle: 'Kỹ sư Phần mềm Senior',
    departmentName: 'Phòng Kỹ thuật',
    contractType: 'indefinite',
    offeredBaseWage: '24000000',
    probationWage: '20400000',
    allowancesWage: '1500000',
    probationMonths: 2,
    startOn: '2026-07-15',
    suggestedProbationEndOn: '2026-09-12',
  },
  preboarding: {
    inviteId: INVITE_ID,
    status: 'submitted',
    linkedEmployeeId: null,
    expectedStartDate: '2026-07-15',
    pdplConsented: true,
    bankCode: 'VCB',
    hasNationalId: true,
    hasTaxCode: true,
    hasBankAccount: true,
    hasInsuranceNumber: false,
    dependentsCount: 1,
  },
};

describe('HR Stage 22 S22-2 hire handover UI & i18n (#8390)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    cache.current.clear();
  });

  it('maintains VI/EN parity with zero em/en dashes and registers all handover error & command keys', () => {
    expect(Object.keys(viMessages.hrRecruiting.hireHandover).sort()).toEqual(
      Object.keys(en.hrRecruiting.hireHandover).sort(),
    );
    expect(Object.keys(viMessages.hrRecruiting.hireHandover.offerStatuses).sort()).toEqual(
      Object.keys(en.hrRecruiting.hireHandover.offerStatuses).sort(),
    );
    expect(Object.keys(viMessages.hrRecruiting.hireHandover.preboardingStatuses).sort()).toEqual(
      Object.keys(en.hrRecruiting.hireHandover.preboardingStatuses).sort(),
    );
    expect(Object.keys(viMessages.hrRecruiting.hireHandover.badges).sort()).toEqual(
      Object.keys(en.hrRecruiting.hireHandover.badges).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.recruiting.candidate).sort()).toEqual(
      Object.keys(en.commands.hr.recruiting.candidate).sort(),
    );
    expect(viMessages.commands.hr.recruiting.candidate.hire_preview).toBeTruthy();
    expect(en.commands.hr.recruiting.candidate.hire_preview).toBeTruthy();

    const serialized = JSON.stringify({
      vi: viMessages.hrRecruiting.hireHandover,
      en: en.hrRecruiting.hireHandover,
      viCmd: viMessages.commands.hr.recruiting.candidate.hire_preview,
      enCmd: en.commands.hr.recruiting.candidate.hire_preview,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014<>]/u);

    for (const code of [
      'HR_CANDIDATE_NOT_FOUND',
      'HR_CANDIDATE_ERASED',
      'HR_EMPLOYEE_ENDED',
      'HR_EMPLOYEE_NOT_FOUND',
      'HR_EMPLOYEE_ERASED',
      'HR_BANK_UNKNOWN',
      'HR_CONTRACT_INVALID',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('renders HrHireHandoverPanel loading, empty, and full readiness states cleanly in VI and EN', () => {
    const loadingHtml = renderLocale(
      <HrHireHandoverPanel
        preview={null}
        isLoading={true}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
      />,
      'vi',
    );
    expect(loadingHtml).toContain('hr-hire-handover-loading');

    const emptyHtml = renderLocale(
      <HrHireHandoverPanel
        preview={{ ...samplePreview, acceptedOffer: null, preboarding: null }}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
      />,
      'en',
    );
    expect(emptyHtml).toContain('hr-hire-handover-empty');

    const fullVi = renderLocale(
      <HrHireHandoverPanel
        preview={samplePreview}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
        onQuickHire={() => undefined}
        canQuickHire={true}
      />,
      'vi',
    );
    expect(fullVi).toContain('hr-hire-handover-panel');
    expect(fullVi).toContain('hr-hire-handover-offer');
    expect(fullVi).toContain('hr-hire-handover-preboarding');
    expect(fullVi).toContain('hr-hire-handover-badges');
    expect(fullVi).toContain('hr-hire-sync-preboarding');
    expect(fullVi).toContain('CCCD');
    expect(fullVi).toContain('MST');
    expect(fullVi).toContain('BHXH');
    expect(fullVi).toContain('Ngân hàng (VCB)');
    expect(fullVi).toContain('PDPL');
    expect(fullVi).toContain('min-h-11');
    expect(fullVi).toContain('tabular-nums');
    expect(fullVi.replaceAll('&amp;', '&')).toContain('Nhận việc & đồng bộ hồ sơ');

    const fullEn = renderLocale(
      <HrHireHandoverPanel
        preview={samplePreview}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
        onQuickHire={() => undefined}
        canQuickHire={true}
      />,
      'en',
    );
    expect(fullEn).toContain('Bank (VCB)');
    expect(fullEn.replaceAll('&amp;', '&')).toContain('Hire & sync profile');
  });

  it('auto-prefills HireCandidatePanel from cached hirePreview and renders 1-click handover CTA', () => {
    cache.current.setQueryData(
      ['hr', 'recruiting', 'candidates', 'hirePreview', { candidateId: CANDIDATE_ID }],
      samplePreview,
    );

    const htmlVi = renderLocale(
      <HireCandidatePanel
        candidate={sampleCandidate}
        opening={sampleOpening}
        departments={[sampleDepartment]}
      />,
      'vi',
    );

    expect(htmlVi).toContain('hr-hire-handover-panel');
    expect(htmlVi).toContain('24000000');
    expect(htmlVi).toContain('20400000');
    expect(htmlVi).toContain('2026-07-15');
    expect(htmlVi).toContain('2026-09-12');
    expect(htmlVi).toContain('Kỹ sư Phần mềm Senior');
    expect(htmlVi).toContain('hr-hire-sync-preboarding');
    expect(htmlVi).toContain('hr-candidate-hire');
    expect(htmlVi.replaceAll('&amp;', '&')).toContain('Nhận việc & đồng bộ hồ sơ');
  });
});
