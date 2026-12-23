// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n parity tests for Stage 17C (#7796, S17-3): Ly pre-boarding readiness AI panel.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrPreboardingAiReadinessResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'org-17c' }),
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
        if (prop === 'key') return () => [...path];
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    queryClient: qc,
    orpc: makeOrpcProxy(),
    client: {
      hr: {
        preboarding: {
          aiReadiness: vi.fn(),
        },
      },
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isStepUpRequired: () => false,
  };
});

const { HrPreboardingAiPanel } = await import('../src/components/hr-preboarding-ai-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { queryClient } = await import('../src/lib/api.ts');

const SAMPLE_RESULT: HrPreboardingAiReadinessResult = {
  status: 'off',
  usedAi: false,
  tainted: true,
  readyToApproveCount: 1,
  summary: 'Tính đến 2026-12-09: 2 lời mời tiếp nhận (1 sẵn sàng HR duyệt, 1 chờ ứng viên gửi).',
  highlights: ['C1 (chờ HR duyệt): đã đủ thông tin chính, sẵn sàng cho HR kiểm tra và duyệt.'],
  nextActions: ['Mở xem thông tin nhạy cảm (MFA) và duyệt 1 hồ sơ đã đủ điều kiện.'],
  deterministicSummary: 'Tính đến 2026-12-09: 2 lời mời tiếp nhận (1 sẵn sàng HR duyệt, 1 chờ ứng viên gửi).',
  counts: {
    totalInvites: 2,
    totalMatchingInvites: 2,
    truncated: false,
    pendingCount: 1,
    readyToApproveCount: 1,
    submittedIncompleteCount: 0,
    approvedCount: 0,
    expiredCount: 0,
    rejectedOrRevokedCount: 0,
    missingCccdCount: 1,
    missingTaxIdCount: 1,
    missingBankCount: 1,
    missingInsuranceCount: 1,
    missingConsentCount: 1,
    expiresSoonCount: 1,
  },
  invites: [
    {
      alias: 'C1',
      inviteId: '00000000-0000-7000-8000-000000000101',
      displayName: 'Nguyễn Thị Tiếp Nhận',
      status: 'submitted',
      expectedStartDate: '2026-12-12',
      daysUntilStart: 3,
      missingCccd: false,
      missingTaxId: false,
      missingBank: false,
      missingInsurance: false,
      missingConsent: false,
      ocrPending: false,
      expiresSoon: false,
      readyToApprove: true,
      dependentsCount: 0,
    },
    {
      alias: 'C2',
      inviteId: '00000000-0000-7000-8000-000000000102',
      displayName: 'Trần Văn Chờ Gửi',
      status: 'pending',
      expectedStartDate: '2026-12-15',
      daysUntilStart: 6,
      missingCccd: true,
      missingTaxId: true,
      missingBank: true,
      missingInsurance: true,
      missingConsent: true,
      ocrPending: true,
      expiresSoon: true,
      readyToApprove: false,
      dependentsCount: 0,
    },
  ],
  totalCount: 2,
  truncated: false,
  promptTruncated: false,
};

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 17C Ly pre-boarding readiness AI UI (#7796)', () => {
  it('maintains vi/en parity for hrPreboarding.aiReadiness, aiMeter, and commands.hr.preboarding', () => {
    expect(Object.keys(viMessages.hrPreboarding.aiReadiness).sort()).toEqual(
      Object.keys(en.hrPreboarding.aiReadiness).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.aiReadiness.status).sort()).toEqual(
      Object.keys(en.hrPreboarding.aiReadiness.status).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.aiReadiness.counts).sort()).toEqual(
      Object.keys(en.hrPreboarding.aiReadiness.counts).sort(),
    );

    expect(viMessages.aiMeter.features.hr_preboarding_readiness).toBeTruthy();
    expect(en.aiMeter.features.hr_preboarding_readiness).toBeTruthy();

    expect(viMessages.commands.hr.preboarding.ai_readiness).toBeTruthy();
    expect(en.commands.hr.preboarding.ai_readiness).toBeTruthy();
    expect(viMessages.commands.hr.preboarding.ai_readiness_source).toBeTruthy();
    expect(en.commands.hr.preboarding.ai_readiness_source).toBeTruthy();
  });

  it('renders HrPreboardingAiPanel with C1..Cn local alias badges, 44px touch targets, and truncation notices', () => {
    queryClient.clear();
    const viHtml = renderWithLocale(
      'vi',
      <HrPreboardingAiPanel initialResultOverride={SAMPLE_RESULT} />,
    ).replaceAll('&amp;', '&');
    expect(viHtml).toContain('hr-preboarding-ai-panel');
    expect(viHtml).toContain('hr-preboarding-ai-btn');
    expect(viHtml).toContain('hr-preboarding-ai-result');
    expect(viHtml).toContain('hr-preboarding-ai-next-actions');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('C1: Nguyễn Thị Tiếp Nhận');
    expect(viHtml).toContain('C2: Trần Văn Chờ Gửi');
    expect(viHtml).toContain(viMessages.hrPreboarding.aiReadiness.advisoryNote);

    const enHtml = renderWithLocale(
      'en',
      <HrPreboardingAiPanel
        initialResultOverride={{
          ...SAMPLE_RESULT,
          truncated: true,
          promptTruncated: true,
          totalCount: 250,
          counts: { ...SAMPLE_RESULT.counts, totalMatchingInvites: 250, truncated: true },
        }}
      />,
    ).replaceAll('&amp;', '&');
    expect(enHtml).toContain(en.hrPreboarding.aiReadiness.title);
    expect(enHtml).toContain(en.hrPreboarding.aiReadiness.advisoryNote);
    expect(enHtml).toContain('hr-preboarding-ai-truncated');
    expect(enHtml).toContain('hr-preboarding-ai-prompt-truncated');

    // Stage 41 S41-2: E1..En active employee alias legend renders even when invites list is empty
    const empOnlyHtml = renderWithLocale(
      'en',
      <HrPreboardingAiPanel
        initialResultOverride={{
          ...SAMPLE_RESULT,
          invites: [],
          employees: [
            {
              alias: 'E1',
              employeeId: '00000000-0000-4000-8000-000000000099',
              displayName: 'Alex Onboarding Gap',
              completenessDone: 2,
              completenessTotal: 5,
              payrollBlockingMissing: ['taxCode', 'bankPayout'],
              hasPendingInvite: false,
              hasSubmittedInvite: false,
            },
          ],
        }}
      />,
    ).replaceAll('&amp;', '&');
    expect(empOnlyHtml).toContain('hr-preboarding-ai-aliases');
    expect(empOnlyHtml).toContain('E1: Alex Onboarding Gap');
  });
});
