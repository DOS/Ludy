// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCandidateView,
  HrInterviewerOption,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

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
          candidates: { returningHistory: vi.fn() },
          interviewBookings: { create: vi.fn(), cancel: vi.fn() },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { InterviewBookingPublicPage } = await import('../src/routes/interview-booking-public.tsx');
const {
  InterviewBookingLinksPanel,
  ReturningApplicantBadge,
  ReturningApplicantHistoryPanel,
} = await import('../src/components/hr-recruiting-stage9d.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const NOW = '2027-04-11T09:00:00.000Z';

const sampleCandidate: HrCandidateView = {
  id: '00000000-0000-7000-8000-000000000021',
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  openingId: '00000000-0000-7000-8000-000000000011',
  openingTitle: 'Kỹ sư Phần mềm',
  departmentId: null,
  departmentName: 'Kỹ thuật',
  displayName: 'Nguyễn Minh Anh',
  email: 'minhanh@hr.test',
  phone: '0901234567',
  stage: 'screening',
  source: 'direct',
  sourceChannel: null,
  referredByEmployeeId: null,
  referredByEmployeeName: null,
  appliedViaCareers: true,
  pdplConsentedAt: NOW,
  hasCv: false,
  cvFilename: null,
  cvSizeBytes: null,
  yearsExperience: 4,
  matchedSkills: ['TypeScript'],
  expectedWage: '25000000',
  agreedWage: null,
  plannedStartOn: null,
  notes: null,
  interviewEventId: null,
  interviewStartsAt: null,
  interviewEndsAt: null,
  interviewerUserId: null,
  interviewerName: null,
  hiredEmployeeId: null,
  hiredAt: null,
  erasedAt: null,
  returningCount: 2,
  createdAt: NOW,
  updatedAt: NOW,
};

const interviewers: HrInterviewerOption[] = [
  { userId: '00000000-0000-7000-8000-000000000031', displayName: 'Trần Chủ Sở Hữu', role: 'owner' },
];

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 9D interview slot-picker & PDPL returning applicant UI (#6012)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders ReturningApplicantBadge, ReturningApplicantHistoryPanel, InterviewBookingLinksPanel, and public booking page in vi & en', () => {
    const badgeVi = wrap(<ReturningApplicantBadge count={2} />, 'vi');
    expect(badgeVi).toContain('Ứng viên quay lại (2)');

    const badgeEn = wrap(<ReturningApplicantBadge count={2} />, 'en');
    expect(badgeEn).toContain('Returning (2)');

    const badgeZero = wrap(<ReturningApplicantBadge count={0} />, 'vi');
    expect(badgeZero).toBe('');

    const historyVi = wrap(<ReturningApplicantHistoryPanel candidate={sampleCandidate} />, 'vi');
    expect(historyVi).toContain(viMessages.hrRecruiting.stage9d.returningHistoryTitle);

    const linksVi = wrap(
      <InterviewBookingLinksPanel candidate={sampleCandidate} interviewers={interviewers} />,
      'vi',
    );
    expect(linksVi).toContain(viMessages.hrRecruiting.stage9d.bookingLink.openForm);
    expect(linksVi).toContain('min-h-11');

    const linksEn = wrap(
      <InterviewBookingLinksPanel candidate={sampleCandidate} interviewers={interviewers} />,
      'en',
    );
    expect(linksEn).toContain(en.hrRecruiting.stage9d.bookingLink.openForm);

    const invalidPublicVi = wrap(<InterviewBookingPublicPage initialToken={null} />, 'vi');
    expect(invalidPublicVi).toContain(viMessages.interviewBookingPublic.invalidTitle);
    expect(invalidPublicVi).not.toContain('turnstile');
    expect(invalidPublicVi).not.toContain('captcha');

    const invalidPublicEn = wrap(<InterviewBookingPublicPage initialToken={null} />, 'en');
    expect(invalidPublicEn).toContain(en.interviewBookingPublic.invalidTitle);
  });

  it('registers all Stage 9D command labels and kernel error codes in both vi & en', () => {
    for (const msg of [viMessages, en]) {
      expect(msg.commands.hr.recruiting.candidate.returning_history).toBeTruthy();
      expect(msg.commands.hr.recruiting.interview_booking.create).toBeTruthy();
      expect(msg.commands.hr.recruiting.interview_booking.list).toBeTruthy();
      expect(msg.commands.hr.recruiting.interview_booking.cancel).toBeTruthy();
      expect(msg.audit.objects.hr.interview_booking_link).toBeTruthy();
      for (const code of [
        'HR_INTERVIEW_BOOKING_ALREADY_USED',
        'HR_INTERVIEW_BOOKING_INVALID',
        'HR_INTERVIEW_BOOKING_LIMIT',
        'HR_INTERVIEW_BOOKING_NOT_FOUND',
        'HR_INTERVIEW_BOOKING_SLOT_INVALID',
      ] as const) {
        expect(KERNEL_ERROR_CODES).toContain(code);
        expect(msg.kernelErrors.codes[code]).toBeTruthy();
      }
    }
  });
});
