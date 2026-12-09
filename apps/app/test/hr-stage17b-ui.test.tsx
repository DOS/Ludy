// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 17B (#7795, S17-2) UI SSR & i18n parity tests.
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPreboardingInviteSummary,
  HrPublicPreboardingView,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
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
        preboarding: {
          create: vi.fn(),
          revoke: vi.fn(),
          approve: vi.fn(),
          reject: vi.fn(),
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

import { HrPreboardingPanel } from '../src/components/hr-preboarding-panel.tsx';
import { PreboardingPublicPage } from '../src/routes/preboarding-public.tsx';

function renderVi(node: ReactNode): string {
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={cache.current}>{node}</QueryClientProvider>
    </I18nProvider>,
  );
}

describe('HR Stage 17B pre-boarding UI & i18n (#7795)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    cache.current.clear();
  });

  it('keeps vi/en parity for preboardingPublic, hrPreboarding, audit, commands, and kernel error codes', () => {
    expect(Object.keys(viMessages.preboardingPublic).sort()).toEqual(
      Object.keys(en.preboardingPublic).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding).sort()).toEqual(
      Object.keys(en.hrPreboarding).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.statuses).sort()).toEqual(
      Object.keys(en.hrPreboarding.statuses).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.fieldTags).sort()).toEqual(
      Object.keys(en.hrPreboarding.fieldTags).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.detailLabels).sort()).toEqual(
      Object.keys(en.hrPreboarding.detailLabels).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.preboarding.invite).sort()).toEqual(
      Object.keys(en.commands.hr.preboarding.invite).sort(),
    );
    expect(viMessages.audit.objects.hr.preboarding_invite).toBeTruthy();
    expect(en.audit.objects.hr.preboarding_invite).toBeTruthy();

    for (const code of [
      'HR_PREBOARDING_INVALID',
      'HR_PREBOARDING_NOT_FOUND',
      'HR_PREBOARDING_STATE_CONFLICT',
      'HR_PREBOARDING_SUBJECT_KEY_CONFLICT',
      'HR_PREBOARDING_LIMIT',
      'HR_JOB_OFFER_NOT_FOUND',
      'HR_JOB_OFFER_FINAL',
      'HR_PDPL_CONSENT_REQUIRED',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
    }
  });

  it('renders invalid capability card when pre-boarding token is absent', () => {
    const html = renderVi(<PreboardingPublicPage initialToken={null} />);
    expect(html).toContain('preboarding-public-invalid');
    expect(html).toContain(viMessages.preboardingPublic.invalidTitle);
    expect(html).not.toMatch(/captcha|turnstile|recaptcha/i);
  });

  it('renders mobile-first pre-boarding form with welcome header, 0-LLM OCR, and PDPL consent checkbox', () => {
    const token = 'A'.repeat(43);
    const view: HrPublicPreboardingView = {
      orgName: 'Cong ty ABC',
      legalEntityName: 'Cong ty TNHH ABC',
      jobTitle: 'Ky su Frontend',
      welcomeNote: 'Hen gap ban vao thu Hai',
      expectedStartDate: '2026-06-01',
      displayName: 'Nguyen Van Preboard',
      expiresAt: '2026-06-15T00:00:00.000Z',
    };
    cache.current.setQueryData(['public-preboarding-view', token], view);

    const html = renderVi(<PreboardingPublicPage initialToken={token} />);
    expect(html).toContain('preboarding-welcome-card');
    expect(html).toContain('Cong ty ABC');
    expect(html).toContain('Cong ty TNHH ABC');
    expect(html).toContain('Ky su Frontend');
    expect(html).toContain('hr-id-ocr-panel');
    expect(html).toContain('preboarding-public-form');
    expect(html).toContain('preboarding-pdpl-consent');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toMatch(/captcha|turnstile|recaptcha/i);
  });

  it('renders HR pre-boarding invites list with masked badges only', () => {
    const items: HrPreboardingInviteSummary[] = [
      {
        id: '01950000-0000-7000-8000-000000000001',
        legalEntityId: '01950000-0000-7000-8000-000000000002',
        candidateId: null,
        jobOfferId: null,
        employeeId: null,
        status: 'submitted',
        displayName: 'Nguyen Van Preboard',
        email: 'preboard@hr.test',
        phone: '0900000001',
        jobTitle: 'Ky su Phan mem',
        expectedStartDate: '2026-06-01',
        welcomeNote: null,
        bankCode: 'VCB',
        hasNationalId: true,
        hasTaxCode: true,
        hasInsuranceNumber: false,
        hasBankAccount: true,
        dependentsCount: 0,
        pdplConsentAt: '2026-05-20T00:00:00.000Z',
        pdplNoticeVersion: '2026-pdpl-v1',
        expiresAt: '2026-06-01T00:00:00.000Z',
        submittedAt: '2026-05-20T00:00:00.000Z',
        reviewedAt: null,
        createdAt: '2026-05-19T00:00:00.000Z',
      },
    ];
    cache.current.setQueryData(['hr', 'preboarding', 'list', {}], items);

    const html = renderVi(<HrPreboardingPanel candidates={[]} />);
    expect(html).toContain('hr-preboarding-panel');
    expect(html).toContain('Nguyen Van Preboard');
    expect(html).toContain(viMessages.hrPreboarding.approveButton);
    expect(html).toContain(viMessages.hrPreboarding.revealDetailsButton);
  });
});
