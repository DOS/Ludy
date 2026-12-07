// SPDX-License-Identifier: AGPL-3.0-only
// Regression UI tests for Stage 12C (#6672 S12-3): 1-click candidate recruiting email drawer inside /hr/recruiting.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CANDIDATE_EMAIL_STATUSES,
  HR_CANDIDATE_EMAIL_TEMPLATE_KINDS,
  type HrCandidateView,
  type HrOpeningView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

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
          email: {
            draft: vi.fn(),
            send: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const {
  CandidateEmailPanel,
  buildCandidateEmailFallbackDraft,
  defaultCandidateEmailTemplateKind,
  renderLiveEmailBodyPreview,
} = await import('../src/components/hr-recruiting-stage12c.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const NOW = '2027-05-03T09:00:00.000Z';
const BOOKING_PATH = '/-/interview#token0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ-';

const sampleOpening: HrOpeningView = {
  id: '00000000-0000-7000-8000-000000000011',
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  departmentId: null,
  title: 'Kỹ sư Phần mềm',
  departmentName: 'Kỹ thuật',
  contractType: 'indefinite',
  region: 'I',
  payFunction: 'admin',
  budgetMinWage: '20000000',
  budgetMaxWage: '35000000',
  requiredSkills: ['TypeScript'],
  publicEnabled: true,
  publicDescription: 'Build reliable HR flows.',
  workLocation: 'TP.HCM',
  status: 'open',
  closedAt: null,
  candidateCount: 1,
  createdAt: NOW,
  updatedAt: NOW,
};

const sampleCandidate: HrCandidateView = {
  id: '00000000-0000-7000-8000-000000000021',
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  openingId: sampleOpening.id,
  openingTitle: sampleOpening.title,
  departmentId: null,
  departmentName: 'Kỹ thuật',
  displayName: 'Nguyễn Minh Anh',
  email: 'minhanh@hr.test',
  phone: '0901234567',
  stage: 'interview',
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
  returningCount: 0,
  createdAt: NOW,
  updatedAt: NOW,
};

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 12C 1-click candidate recruiting email UI (#6672)', () => {
  beforeEach(() => {
    cache.current.clear();
  });

  it('renders embedded candidate email drawer with template selector, Ly draft button, live preview, and 44px touch targets in VI & EN', () => {
    const closedVi = wrap(
      <CandidateEmailPanel
        candidate={sampleCandidate}
        opening={sampleOpening}
        latestBookingPath={BOOKING_PATH}
      />,
      'vi',
    );
    expect(closedVi).toContain('hr-candidate-email-panel');
    expect(closedVi).toContain('hr-candidate-email-toggle');
    expect(closedVi).toContain('min-h-11');
    expect(closedVi).toContain(viMessages.hrRecruiting.stage12c.email.title);

    const openVi = wrap(
      <CandidateEmailPanel
        candidate={sampleCandidate}
        opening={sampleOpening}
        latestBookingPath={BOOKING_PATH}
        initialOpen={true}
      />,
      'vi',
    );
    expect(openVi).toContain('hr-candidate-email-drawer');
    expect(openVi).toContain('hr-candidate-email-template');
    expect(openVi).toContain('hr-candidate-email-ly-draft');
    expect(openVi).toContain('hr-candidate-email-preview');
    expect(openVi).toContain('hr-candidate-email-preview-body');
    expect(openVi).toContain('[overflow-wrap:anywhere]');
    expect(openVi).toContain('break-words');
    expect(openVi).toContain('hr-candidate-email-send');
    expect(openVi).toContain(BOOKING_PATH);
    expect(openVi).toContain(viMessages.hrRecruiting.stage12c.email.sendButton);

    const openEn = wrap(
      <CandidateEmailPanel
        candidate={sampleCandidate}
        opening={sampleOpening}
        initialOpen={true}
      />,
      'en',
    );
    expect(openEn).toContain(en.hrRecruiting.stage12c.email.title);
    expect(openEn).toContain(en.hrRecruiting.stage12c.email.lyDraftButton);
    expect(openEn).toContain(en.hrRecruiting.stage12c.email.previewTitle);

    const missingEmailVi = wrap(
      <CandidateEmailPanel
        candidate={{ ...sampleCandidate, email: null }}
        opening={sampleOpening}
        initialOpen={true}
      />,
      'vi',
    );
    expect(missingEmailVi).toContain('hr-candidate-email-missing');
  });

  it('builds deterministic templates, resolves live booking preview, and registers all VI/EN command, audit, and error keys', () => {
    expect(defaultCandidateEmailTemplateKind('screening')).toBe('interview_invite');
    expect(defaultCandidateEmailTemplateKind('rejected')).toBe('rejection_thankyou');
    expect(defaultCandidateEmailTemplateKind('offer')).toBe('offer_letter');

    const fallback = buildCandidateEmailFallbackDraft({
      templateKind: 'interview_invite',
      lang: 'vi',
      candidateName: 'Nguyễn Minh Anh',
      roleTitle: 'Kỹ sư Phần mềm',
      includeBookingLink: true,
    });
    expect(fallback.body).toContain('{{booking_link}}');
    expect(
      renderLiveEmailBodyPreview({
        body: fallback.body,
        bookingUrl: BOOKING_PATH,
        includeBookingLink: true,
        templateKind: 'interview_invite',
        bookingMissingHint: 'fallback',
      }),
    ).toContain(BOOKING_PATH);

    for (const msg of [viMessages, en]) {
      expect(msg.commands.hr.recruiting.email.list).toBeTruthy();
      expect(msg.commands.hr.recruiting.email.send).toBeTruthy();
      expect(msg.commands.hr.recruiting.email.draft_read).toBeTruthy();
      expect(msg.commands.hr.recruiting.email.draft_audit).toBeTruthy();
      expect(msg.audit.objects.hr.candidate_email_delivery).toBeTruthy();
      for (const kind of HR_CANDIDATE_EMAIL_TEMPLATE_KINDS) {
        expect(msg.hrRecruiting.stage12c.email.templates[kind]).toBeTruthy();
      }
      for (const status of HR_CANDIDATE_EMAIL_STATUSES) {
        expect(msg.hrRecruiting.stage12c.email.statuses[status]).toBeTruthy();
      }
      for (const code of [
        'HR_CANDIDATE_EMAIL_MISSING',
        'HR_CANDIDATE_EMAIL_BOOKING_LINK_INVALID',
        'HR_CANDIDATE_EMAIL_EMPTY',
        'HR_ORG_SLUG_REQUIRED',
      ] as const) {
        expect(KERNEL_ERROR_CODES).toContain(code);
        expect(msg.kernelErrors.codes[code]).toBeTruthy();
      }
    }
  });
});
