// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & i18n parity tests for Stage 16C (#7408): 05-2/BK-QTT-TNCN declaration option
// and Ly contractor PIT compliance AI panel inside HrContractorsWorkspace.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  HR_DECLARATION_KINDS,
  type HrContractorAiCheckResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'org-16c' }),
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
        if (prop === 'key') return () => [...path];
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    queryClient: qc,
    orpc: makeOrpcProxy(),
    client: {
      hr: {
        payroll: { laborCheck: vi.fn() },
        contractors: { aiCheck: vi.fn() },
      },
    },
    clientForOrg: () => ({ hr: { payroll: { laborCheck: vi.fn() } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'org-16c',
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
  };
});

const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { HrContractorsWorkspace } = await import('../src/components/hr-contractors-workspace.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { queryClient } = await import('../src/lib/api.ts');

const ENTITIES: LegalEntity[] = [
  {
    id: '00000000-0000-7000-8000-000000000001',
    name: 'Cong ty TNHH Ludy 16C',
    taxCode: '0312345678',
    kind: 'company',
    parentId: null,
    isDefault: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
];

const SAMPLE_AI_RESULT: HrContractorAiCheckResult = {
  taxYear: 2026,
  status: 'off',
  tainted: true,
  summary: 'Năm tính thuế 2026: 2 CTV (1 thiếu MST, 1 cảnh báo tách thanh toán trong tháng).',
  highlights: ['C2 (cư trú): thiếu mã số thuế cá nhân; có dấu hiệu tách chi trả nhiều lần trong cùng tháng.'],
  deterministicSummary: 'Năm tính thuế 2026: 2 CTV (1 thiếu MST, 1 cảnh báo tách thanh toán trong tháng).',
  counts: {
    totalContractors: 2,
    activeContractors: 2,
    residentCount: 2,
    nonResidentCount: 0,
    missingTaxCodeCount: 1,
    missingNationalIdCount: 1,
    active08CkCount: 1,
    over2MTaxableWithoutExemptionCount: 1,
    nonResidentZeroPitCount: 0,
    monthlySplitWarningCount: 1,
    totalApprovedOrPaidPayouts: 2,
    draftPayoutCount: 1,
  },
  contractors: [
    {
      alias: 'C1',
      contractorId: '00000000-0000-7000-8000-000000000101',
      displayName: 'Lê Thị Thanh Mai',
      residencyStatus: 'resident',
      status: 'active',
      missingTaxCode: false,
      missingNationalId: false,
      hasActive08Ck: true,
      hasMonthlySplitWarning: false,
      payoutCount: 1,
      draftPayoutCount: 0,
      over2MTaxableWithoutExemptionCount: 0,
      nonResidentZeroPitCount: 0,
      erased: false,
    },
    {
      alias: 'C2',
      contractorId: '00000000-0000-7000-8000-000000000102',
      displayName: 'Trần Văn Bình',
      residencyStatus: 'resident',
      status: 'active',
      missingTaxCode: true,
      missingNationalId: true,
      hasActive08Ck: false,
      hasMonthlySplitWarning: true,
      payoutCount: 1,
      draftPayoutCount: 1,
      over2MTaxableWithoutExemptionCount: 1,
      nonResidentZeroPitCount: 0,
      erased: false,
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

describe('HR Stage 16C 05-2/BK-QTT-TNCN & Ly contractor AI UI (#7408)', () => {
  it('maintains vi/en parity for qtt_05_2, aiCheck, aiMeter, and commands.hr.contractor', () => {
    expect(HR_DECLARATION_KINDS).toContain('qtt_05_2');
    expect(viMessages.hrDeclarations.kinds.qtt_05_2).toBeTruthy();
    expect(en.hrDeclarations.kinds.qtt_05_2).toBeTruthy();

    expect(Object.keys(viMessages.hrPayroll.contractors.aiCheck).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.aiCheck).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.aiCheck.status).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.aiCheck.status).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.contractors.aiCheck.counts).sort()).toEqual(
      Object.keys(en.hrPayroll.contractors.aiCheck.counts).sort(),
    );

    expect(viMessages.aiMeter.features.hr_contractor_payout_check).toBeTruthy();
    expect(en.aiMeter.features.hr_contractor_payout_check).toBeTruthy();

    expect(viMessages.commands.hr.contractor.ai_check).toBeTruthy();
    expect(en.commands.hr.contractor.ai_check).toBeTruthy();
    expect(viMessages.commands.hr.contractor.ai_check_source).toBeTruthy();
    expect(en.commands.hr.contractor.ai_check_source).toBeTruthy();
  });

  it('renders 05-2/BK-QTT-TNCN option in /hr/declarations in both vi and en', () => {
    queryClient.clear();
    const viHtml = renderWithLocale('vi', <HrDeclarationsContent orgSlug="org-16c" />).replaceAll('&amp;', '&');
    expect(viHtml).toContain('value="qtt_05_2"');
    expect(viHtml).toContain(viMessages.hrDeclarations.kinds.qtt_05_2);

    const enHtml = renderWithLocale('en', <HrDeclarationsContent orgSlug="org-16c" />).replaceAll('&amp;', '&');
    expect(enHtml).toContain('value="qtt_05_2"');
    expect(enHtml).toContain(en.hrDeclarations.kinds.qtt_05_2);
  });

  it('renders Ly contractor compliance panel inside HrContractorsWorkspace with 44px phone targets in vi and en', () => {
    queryClient.clear();
    queryClient.setQueryData(['org', 'get', null], { role: 'owner' });
    queryClient.setQueryData(['legalEntities', 'list', null], ENTITIES);
    queryClient.setQueryData(['hr', 'contractors', 'list', { status: 'active', limit: 100 }], []);

    const viHtml = renderWithLocale(
      'vi',
      <HrContractorsWorkspace initialAiOverride={SAMPLE_AI_RESULT} />,
    ).replaceAll('&amp;', '&');
    expect(viHtml).toContain('hr-contractor-ai-panel');
    expect(viHtml).toContain('hr-contractor-ai-check-btn');
    expect(viHtml).toContain('hr-contractor-ai-result');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain(viMessages.hrPayroll.contractors.aiCheck.title);
    expect(viHtml).toContain(viMessages.hrPayroll.contractors.aiCheck.advisoryNote);
    expect(viHtml).toContain('C1: Lê Thị Thanh Mai');

    const enHtml = renderWithLocale(
      'en',
      <HrContractorsWorkspace
        initialAiOverride={{
          ...SAMPLE_AI_RESULT,
          truncated: true,
          promptTruncated: true,
          counts: { ...SAMPLE_AI_RESULT.counts, totalMatchingContractors: 1200, truncated: true },
        }}
      />,
    ).replaceAll('&amp;', '&');
    expect(enHtml).toContain(en.hrPayroll.contractors.aiCheck.title);
    expect(enHtml).toContain(en.hrPayroll.contractors.aiCheck.advisoryNote);
    expect(enHtml).toContain('hr-contractor-ai-truncated');
    expect(enHtml).toContain('hr-contractor-ai-prompt-truncated');
  });
});
