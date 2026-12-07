// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCandidateView,
  HrInterviewerOption,
  HrJobOfferView,
  HrOpeningView,
  HrScorecardView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({}),
}));

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  cache.current = new QueryClient();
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
          openings: { add: vi.fn(), edit: vi.fn(), close: vi.fn() },
          candidates: { cvDownload: vi.fn() },
          scorecards: { create: vi.fn(), update: vi.fn(), summary: vi.fn() },
          offers: { create: vi.fn(), update: vi.fn(), approve: vi.fn(), markStatus: vi.fn(), pdf: vi.fn() },
          jdDraft: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { OpeningForm } = await import('../src/routes/hr-recruiting.tsx');
const { PublicCareersPage, formatSalaryBandLabel, readInitialReferrerFromSearch } = await import(
  '../src/routes/careers-public.tsx'
);
const {
  CandidateCvAndConsentSummary,
  InterviewScorecardsPanel,
  JobOffersPanel,
  PublicCareersLinkBar,
  computeOfferTotalPreview,
  computeScorecardFormAverage,
  slugifyCriterionKey,
} = await import('../src/components/hr-recruiting-stage7f.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000001';
const OPENING_ID = '00000000-0000-7000-8000-000000000011';
const CANDIDATE_ID = '00000000-0000-7000-8000-000000000021';
const OWNER_ID = '00000000-0000-7000-8000-000000000031';
const REF_EMP_ID = '00000000-0000-7000-8000-000000000051';
const SCORECARD_ID = '00000000-0000-7000-8000-000000000061';
const OFFER_ID = '00000000-0000-7000-8000-000000000071';
const NOW = '2027-04-05T03:00:00.000Z';

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

const sampleOpening: HrOpeningView = {
  id: OPENING_ID,
  legalEntityId: ENTITY_ID,
  departmentId: null,
  title: 'Kỹ sư Phần mềm',
  departmentName: 'Kỹ thuật',
  contractType: 'indefinite',
  region: 'I',
  payFunction: 'admin',
  budgetMinWage: '22000000',
  budgetMaxWage: '35000000',
  requiredSkills: ['TypeScript', 'PostgreSQL'],
  publicEnabled: true,
  publicDescription: 'Phát triển nền tảng Ludy cho doanh nghiệp vừa và nhỏ.',
  workLocation: 'Quận 1, TP. Hồ Chí Minh',
  status: 'open',
  closedAt: null,
  candidateCount: 2,
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleCandidate: HrCandidateView = {
  id: CANDIDATE_ID,
  legalEntityId: ENTITY_ID,
  openingId: OPENING_ID,
  openingTitle: 'Kỹ sư Phần mềm',
  departmentId: null,
  departmentName: 'Kỹ thuật',
  displayName: 'Võ Minh Anh',
  email: 'minhanh@hr.test',
  phone: '0901234567',
  stage: 'interview',
  source: 'referral',
  sourceChannel: null,
  referredByEmployeeId: REF_EMP_ID,
  referredByEmployeeName: 'Đoàn Giới Thiệu',
  appliedViaCareers: true,
  pdplConsentedAt: NOW,
  hasCv: true,
  cvFilename: 'Vo-Minh-Anh-CV.pdf',
  cvSizeBytes: 24576,
  yearsExperience: 4,
  matchedSkills: ['TypeScript'],
  expectedWage: '26000000',
  agreedWage: null,
  plannedStartOn: '2027-05-03',
  notes: null,
  interviewEventId: null,
  interviewStartsAt: null,
  interviewEndsAt: null,
  interviewerUserId: OWNER_ID,
  interviewerName: 'Trần Chủ Sở Hữu',
  hiredEmployeeId: null,
  hiredAt: null,
  erasedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
};

describe('HR Stage 7F public careers, scorecards, Ly C1 summary, and Offer Letter UI (#5383)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('computes decimal-exact offer totals, scorecard averages, criterion slugs, and public careers helpers', () => {
    expect(computeOfferTotalPreview('18500000', '1500000')).toBe('20000000');
    expect(computeOfferTotalPreview('18500000.25', '1499999.75')).toBe('20000000');
    expect(computeOfferTotalPreview('18500000.10', '0.20')).toBe('18500000.30');
    expect(computeOfferTotalPreview('invalid', '0')).toBeNull();

    expect(
      computeScorecardFormAverage([
        { key: 'a', label: 'A', score: 5 },
        { key: 'b', label: 'B', score: 4 },
        { key: 'c', label: 'C', score: 4 },
      ]),
    ).toBe('4.33');

    expect(slugifyCriterionKey('Kỹ năng chuyên môn & Độc lập', 0)).toBe('ky_nang_chuyen_mon_doc_lap_1');
    expect(readInitialReferrerFromSearch(`?ref=${REF_EMP_ID}`)).toBe(REF_EMP_ID);
    expect(readInitialReferrerFromSearch('?ref=not-a-uuid')).toBe('');

    const fmt = (v: string) => `${v} VND`;
    const labels = {
      negotiable: 'Thỏa thuận',
      band: (min: string, max: string) => `${min} - ${max}`,
      from: (min: string) => `Từ ${min}`,
      upTo: (max: string) => `Tối đa ${max}`,
    };
    expect(formatSalaryBandLabel({ budgetMinWage: '20000000', budgetMaxWage: '30000000' }, fmt, labels)).toBe(
      '20000000 VND - 30000000 VND',
    );
    expect(formatSalaryBandLabel({ budgetMinWage: null, budgetMaxWage: null }, fmt, labels)).toBe('Thỏa thuận');
  });

  it('renders public careers toggle, Ly JD draft button, copy link bar, PDPL consent metadata, scorecards, and offers with 44px touch targets in VI and EN', () => {
    const interviewers: HrInterviewerOption[] = [{ userId: OWNER_ID, displayName: 'Trần Chủ Sở Hữu', role: 'owner' }];
    const scorecard: HrScorecardView = {
      id: SCORECARD_ID,
      legalEntityId: ENTITY_ID,
      candidateId: CANDIDATE_ID,
      interviewerUserId: OWNER_ID,
      interviewerName: 'Trần Chủ Sở Hữu',
      criteria: [
        { key: 'role_skill', label: 'Kỹ năng chuyên môn', score: 5 },
        { key: 'problem_solving', label: 'Giải quyết vấn đề', score: 4 },
        { key: 'collaboration', label: 'Phối hợp đội ngũ', score: 4 },
      ],
      averageScore: '4.33',
      recommendation: 'strong_yes',
      notes: 'Nắm rất chắc nghiệp vụ.',
      createdBy: OWNER_ID,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const draftOffer: HrJobOfferView = {
      id: OFFER_ID,
      legalEntityId: ENTITY_ID,
      candidateId: CANDIDATE_ID,
      openingId: OPENING_ID,
      offerNumber: 'TM-202704-0001',
      jobTitle: 'Kỹ sư Phần mềm',
      departmentName: 'Kỹ thuật',
      contractType: 'indefinite',
      offeredBaseWage: '26000000',
      probationWage: '22100000',
      allowancesWage: '2000000',
      totalMonthlyCompensation: '28000000',
      probationMonths: 2,
      startOn: '2027-05-03',
      expiresOn: '2027-04-20',
      notes: 'Phụ cấp ăn trưa.',
      status: 'draft',
      approvedBy: null,
      approvedAt: null,
      sentAt: null,
      decidedAt: null,
      signEnvelopeId: null,
      createdBy: OWNER_ID,
      createdAt: NOW,
      updatedAt: NOW,
    };

    cache.current.setQueryData(['hr', 'recruiting', 'scorecards', 'list', { candidateId: CANDIDATE_ID }], [scorecard]);
    cache.current.setQueryData(['hr', 'recruiting', 'offers', 'list', { candidateId: CANDIDATE_ID }], [draftOffer]);

    const openingHtmlVi = wrap(
      <OpeningForm opening={sampleOpening} departments={[]} entities={[]} orgSlug="acme-vn" onClose={() => undefined} />,
      'vi',
    );
    expect(openingHtmlVi).toContain('hr-opening-public-enabled');
    expect(openingHtmlVi).toContain('/careers/acme-vn');
    expect(openingHtmlVi).toContain(viMessages.hrRecruiting.stage7f.jdDraftButton);
    expect(openingHtmlVi).toContain('min-h-11');

    const linkBarEn = wrap(<PublicCareersLinkBar orgSlug="acme-vn" />, 'en');
    expect(linkBarEn).toContain('/careers/acme-vn');
    expect(linkBarEn).toContain(en.hrRecruiting.stage7f.copyPublicLink);

    const metaVi = wrap(<CandidateCvAndConsentSummary candidate={sampleCandidate} />, 'vi');
    expect(metaVi).toContain(viMessages.hrRecruiting.stage7f.appliedViaCareersBadge);
    expect(metaVi).toContain('Đoàn Giới Thiệu');
    expect(metaVi).toContain('Vo-Minh-Anh-CV.pdf');
    expect(metaVi).toContain('91/2025/QH15');

    const scorecardsVi = wrap(<InterviewScorecardsPanel candidate={sampleCandidate} interviewers={interviewers} />, 'vi');
    // The average follows the reader's separator (#6262).
    expect(scorecardsVi).toContain('4,33');
    expect(scorecardsVi).toContain(viMessages.hrRecruiting.stage7f.scorecards.lySummaryTitle);
    expect(scorecardsVi).toContain('C1');

    const offersDraftVi = wrap(<JobOffersPanel candidate={sampleCandidate} opening={sampleOpening} />, 'vi');
    expect(offersDraftVi).toContain('TM-202704-0001');
    expect(offersDraftVi).toContain(viMessages.hrRecruiting.stage7f.offers.approveButton);
    expect(offersDraftVi).not.toContain(viMessages.hrRecruiting.stage7f.offers.downloadPdfButton);
    expect(offersDraftVi).toContain(viMessages.hrRecruiting.stage7f.offers.manualSendNotice);

    const approvedOffer: HrJobOfferView = {
      ...draftOffer,
      status: 'approved',
      approvedBy: OWNER_ID,
      approvedAt: NOW,
    };
    cache.current.setQueryData(['hr', 'recruiting', 'offers', 'list', { candidateId: CANDIDATE_ID }], [approvedOffer]);

    const offersApprovedVi = wrap(<JobOffersPanel candidate={sampleCandidate} opening={sampleOpening} />, 'vi');
    expect(offersApprovedVi).toContain(viMessages.hrRecruiting.stage7f.offers.downloadPdfButton);
    expect(offersApprovedVi).toContain(viMessages.hrRecruiting.stage7f.offers.markSentButton);

    const offersEn = wrap(<JobOffersPanel candidate={sampleCandidate} opening={sampleOpening} />, 'en');
    expect(offersEn).toContain(en.hrRecruiting.stage7f.offers.downloadPdfButton);
    expect(offersEn).toContain(en.hrRecruiting.stage7f.offers.manualSendNotice);

    const voidedOffer: HrJobOfferView = { ...draftOffer, status: 'voided' };
    cache.current.setQueryData(['hr', 'recruiting', 'offers', 'list', { candidateId: CANDIDATE_ID }], [voidedOffer]);
    const offersVoidedVi = wrap(<JobOffersPanel candidate={sampleCandidate} opening={sampleOpening} />, 'vi');
    expect(offersVoidedVi).not.toContain(viMessages.hrRecruiting.stage7f.offers.downloadPdfButton);

    const publicCareersLoadingVi = wrap(<PublicCareersPage orgSlug="acme-vn" />, 'vi');
    expect(publicCareersLoadingVi).toContain('<h1');
    expect(publicCareersLoadingVi).toContain(viMessages.careersPublic.badge);

    expect(Object.keys(viMessages.hrRecruiting.stage7f).sort()).toEqual(Object.keys(en.hrRecruiting.stage7f).sort());
    expect(Object.keys(viMessages.hrRecruiting.stage7f.scorecards).sort()).toEqual(
      Object.keys(en.hrRecruiting.stage7f.scorecards).sort(),
    );
    expect(Object.keys(viMessages.hrRecruiting.stage7f.offers).sort()).toEqual(
      Object.keys(en.hrRecruiting.stage7f.offers).sort(),
    );
    expect(viMessages.hrRecruiting.stage7f.scorecards.criterionScoreAria).toContain('{index}');
    expect(en.hrRecruiting.stage7f.scorecards.criterionScoreAria).toContain('{index}');
    expect(viMessages.hrRecruiting.stage7f.cvDownloaded).toContain('{filename}');
    expect(en.hrRecruiting.stage7f.offers.pdfDownloaded).toContain('{filename}');
  });
});
