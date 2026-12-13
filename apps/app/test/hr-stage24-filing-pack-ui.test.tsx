// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 24 (S24-2, #8528): UI SSR, mobile >=44px target, i18n parity, and safety tests
// for HrFilingPackCard on /hr/declarations.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrFilingPackSummary } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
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
  const api = {
    legalEntities: { list: vi.fn() },
    hr: {
      payroll: {
        filingPack: {
          summary: vi.fn(),
          export: vi.fn(),
        },
      },
    },
  };
  return {
    orpc: node([]),
    client: api,
    clientForOrg: () => api,
    queryClient: cache.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

const { HrFilingPackCard } = await import('../src/components/hr-filing-pack-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function renderLocale(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  ).replaceAll('&amp;', '&');
}

const MATCHED_SUMMARY: HrFilingPackSummary = {
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  legalEntityName: 'Cong ty TNHH Ludy',
  month: '2026-08',
  quarter: '2026-Q3',
  regime: 'tt133',
  runCount: 1,
  approvedMonth: true,
  d02EmployeeCount: 12,
  d02ChangeCount: 3,
  kkQuarterMonths: ['2026-07', '2026-08'],
  kkTaxableTotal: '240000000',
  kkPitWithheldTotal: '15000000',
  monthPitWithheldTotal: '8000000',
  gl3335Credit: '8000000',
  glQuarter3335Credit: '15000000',
  glAvailable: true,
  pitMatchesGl: true,
  glAllMatched: true,
  glTieOut: [
    {
      accountCode: '334',
      accountLabel: 'Phải trả người lao động',
      expectedAccrued: '100000000',
      glCredit: '100000000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
    {
      accountCode: '3335',
      accountLabel: 'Thuế thu nhập cá nhân (TNCN)',
      expectedAccrued: '8000000',
      glCredit: '8000000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
  ],
  ready: true,
  warnings: [],
};

describe('HR Stage 24 (S24-2) HrFilingPackCard UI & i18n (#8528)', () => {
  it('renders all required data-testids, 44px responsive download button, tabular-nums, and notice in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(<HrFilingPackCard orgSlug="acme" summaryOverride={MATCHED_SUMMARY} />, locale);
      expect(html).toContain('data-testid="hr-filing-pack-card"');
      expect(html).toContain('data-testid="hr-filing-pack-month"');
      expect(html).toContain('data-testid="hr-filing-pack-d02-badge"');
      expect(html).toContain('data-testid="hr-filing-pack-kk-badge"');
      expect(html).toContain('data-testid="hr-filing-pack-pit-tieout"');
      expect(html).toContain('data-testid="hr-filing-pack-download-btn"');
      expect(html).toContain('data-testid="hr-filing-pack-notice"');

      // 44px touch target + responsive text wrap + tabular-nums
      expect(html).toContain('min-h-11');
      expect(html).toContain('max-w-full');
      expect(html).toContain('max-sm:h-auto');
      expect(html).toContain('max-sm:whitespace-normal');
      expect(html).toContain('tabular-nums');

      const messages = locale === 'vi' ? viMessages : en;
      expect(html).toContain(messages.hrDeclarations.filingPack.notSent);
      expect(html).toContain(messages.hrDeclarations.filingPack.pitTieOutMatch);
      expect(html).not.toContain('disabled=""');
    }
  });

  it('renders mismatch badge, unapproved disabled state, and error container cleanly', () => {
    const mismatchHtml = renderLocale(
      <HrFilingPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_SUMMARY,
          pitMatchesGl: false,
          glAllMatched: false,
          glQuarter3335Credit: '0',
        }}
      />,
      'vi',
    );
    expect(mismatchHtml).toContain(viMessages.hrDeclarations.filingPack.pitTieOutMismatch);

    const unapprovedHtml = renderLocale(
      <HrFilingPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_SUMMARY,
          runCount: 0,
          approvedMonth: false,
          ready: false,
        }}
      />,
      'en',
    );
    expect(unapprovedHtml).toContain('disabled=""');
    expect(unapprovedHtml).toContain('2026-08');

    const errorHtml = renderLocale(
      <HrFilingPackCard
        orgSlug="acme"
        summaryOverride={MATCHED_SUMMARY}
        errorOverride={new Error('Boom filing pack')}
      />,
      'vi',
    );
    expect(errorHtml).toContain('data-testid="hr-filing-pack-error"');
    expect(errorHtml).toContain('Boom filing pack');
  });

  it('keeps VI/EN i18n parity, zero em/en dashes, zero angle brackets in copy, and registers kernel error code', () => {
    const viPack = viMessages.hrDeclarations.filingPack;
    const enPack = en.hrDeclarations.filingPack;
    expect(Object.keys(viPack).sort()).toEqual(Object.keys(enPack).sort());
    expect(Object.keys(viPack.cols).sort()).toEqual(Object.keys(enPack.cols).sort());

    const allStrings = [
      ...Object.values(viPack).filter((v): v is string => typeof v === 'string'),
      ...Object.values(enPack).filter((v): v is string => typeof v === 'string'),
      ...Object.values(viPack.cols),
      ...Object.values(enPack.cols),
    ];
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toContain('\u2014');
      expect(s).not.toContain('\u2013');
      expect(s).not.toContain('<');
      expect(s).not.toContain('>');
    }

    expect(KERNEL_ERROR_CODES).toContain('HR_FILING_PACK_NOT_APPROVED');
    expect(viMessages.kernelErrors.codes.HR_FILING_PACK_NOT_APPROVED).toBeTruthy();
    expect(en.kernelErrors.codes.HR_FILING_PACK_NOT_APPROVED).toBeTruthy();
    expect(viMessages.commands.hr.payroll.filing_pack.summary).toBeTruthy();
    expect(viMessages.commands.hr.payroll.filing_pack.export).toBeTruthy();
    expect(en.commands.hr.payroll.filing_pack.summary).toBeTruthy();
    expect(en.commands.hr.payroll.filing_pack.export).toBeTruthy();

    const componentSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'hr-filing-pack-card.tsx'),
      'utf8',
    );
    expect(componentSrc).not.toContain('\u2014');
    expect(componentSrc).not.toContain('\u2013');
  });
});
