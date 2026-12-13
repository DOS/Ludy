// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 25 (S25-2, #8576): UI SSR, mobile >=44px target, i18n parity, and safety tests
// for HrPitAnnualPackCard on /hr/declarations.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrPitAnnualPackSummary } from '@ludy/kernel-contract';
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
        pitAnnual: {
          summary: vi.fn(),
          export: vi.fn(),
        },
        pitFinalization: {
          batchIssue03: vi.fn(),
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

const { HrPitAnnualPackCard } = await import('../src/components/hr-pit-annual-pack-card.tsx');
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

const MATCHED_ANNUAL_SUMMARY: HrPitAnnualPackSummary = {
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  legalEntityName: 'Cong ty TNHH Ludy',
  taxYear: 2026,
  ready: true,
  approvedMonths: ['2026-07', '2026-08'],
  contractorPayoutCount: 3,
  row051Count: 5,
  row052Count: 2,
  employeePitTotal: '18000000',
  contractorPitTotal: '2000000',
  expectedTotalPit: '20000000',
  glAvailable: true,
  gl3335AnnualCredit: '20000000',
  gl3335AnnualDebit: '15000000',
  annualDelta: '0',
  pitMatchesGl: true,
  eligibleCount: 5,
  authorizedCount: 4,
  missing03TncnCount: 2,
  issued03TncnCount: 1,
  warnings: [],
};

describe('HR Stage 25 (S25-2) HrPitAnnualPackCard UI & i18n (#8576)', () => {
  it('renders required data-testids, 44px responsive buttons, tabular-nums, and notice in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <HrPitAnnualPackCard
          orgSlug="acme"
          summaryOverride={MATCHED_ANNUAL_SUMMARY}
          entitiesOverride={[
            { id: '00000000-0000-7000-8000-000000000001', name: 'Tru so chinh' },
            { id: '00000000-0000-7000-8000-000000000002', name: 'Chi nhanh 2' },
          ]}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-pit-annual-pack-card"');
      expect(html).toContain('data-testid="hr-pit-annual-year"');
      expect(html).toContain('data-testid="hr-pit-annual-entity"');
      expect(html).toContain('data-testid="hr-pit-annual-download-btn"');
      expect(html).toContain('data-testid="hr-pit-annual-batch-03-btn"');
      expect(html).toContain('data-testid="hr-pit-annual-051-badge"');
      expect(html).toContain('data-testid="hr-pit-annual-052-badge"');
      expect(html).toContain('data-testid="hr-pit-annual-tieout"');
      expect(html).toContain('data-testid="hr-pit-annual-missing-03-badge"');
      expect(html).toContain('data-testid="hr-pit-annual-notice"');

      // 44px touch target + responsive text wrap + tabular-nums
      expect(html).toContain('min-h-11');
      expect(html).toContain('max-w-full');
      expect(html).toContain('max-sm:h-auto');
      expect(html).toContain('max-sm:whitespace-normal');
      expect(html).toContain('tabular-nums');

      const messages = locale === 'vi' ? viMessages : en;
      expect(html).toContain(messages.hrDeclarations.pitAnnualPack.notSent);
      expect(html).toContain(messages.hrDeclarations.pitAnnualPack.tieOutMatch);
      expect(html).not.toContain('disabled=""');
    }
  });

  it('renders mismatch badge, unready disabled download, zero-missing disabled batch button, and error container', () => {
    const mismatchHtml = renderLocale(
      <HrPitAnnualPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_ANNUAL_SUMMARY,
          pitMatchesGl: false,
          gl3335AnnualCredit: '0',
          annualDelta: '20000000',
          missing03TncnCount: 0,
        }}
      />,
      'vi',
    );
    expect(mismatchHtml).toContain(viMessages.hrDeclarations.pitAnnualPack.tieOutMismatch);
    expect(mismatchHtml).toContain('disabled=""');

    const unreadyHtml = renderLocale(
      <HrPitAnnualPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_ANNUAL_SUMMARY,
          ready: false,
          approvedMonths: [],
          contractorPayoutCount: 0,
          missing03TncnCount: 0,
        }}
      />,
      'en',
    );
    expect(unreadyHtml).toContain('disabled=""');
    expect(unreadyHtml).toContain('2026');

    const errorHtml = renderLocale(
      <HrPitAnnualPackCard
        orgSlug="acme"
        summaryOverride={MATCHED_ANNUAL_SUMMARY}
        errorOverride={new Error('Boom annual pit pack')}
      />,
      'vi',
    );
    expect(errorHtml).toContain('data-testid="hr-pit-annual-error"');
    expect(errorHtml).toContain('Boom annual pit pack');
  });

  it('keeps VI/EN i18n parity, zero em/en dashes, zero angle brackets in copy, and registers kernel error code & commands', () => {
    const viPack = viMessages.hrDeclarations.pitAnnualPack;
    const enPack = en.hrDeclarations.pitAnnualPack;
    expect(Object.keys(viPack).sort()).toEqual(Object.keys(enPack).sort());

    const allStrings: string[] = [];
    for (const val of [...Object.values(viPack), ...Object.values(enPack)]) {
      if (typeof val === 'string') {
        allStrings.push(val);
      }
    }
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toContain('\u2014');
      expect(s).not.toContain('\u2013');
      expect(s).not.toContain('<');
      expect(s).not.toContain('>');
    }

    expect(KERNEL_ERROR_CODES).toContain('HR_PIT_ANNUAL_NOT_READY');
    expect(viMessages.kernelErrors.codes.HR_PIT_ANNUAL_NOT_READY).toBeTruthy();
    expect(en.kernelErrors.codes.HR_PIT_ANNUAL_NOT_READY).toBeTruthy();
    expect(viMessages.commands.hr.payroll.pit_annual.summary).toBeTruthy();
    expect(viMessages.commands.hr.payroll.pit_annual.export).toBeTruthy();
    expect(viMessages.commands.hr.payroll.pit_finalization.batch_issue_03).toBeTruthy();
    expect(en.commands.hr.payroll.pit_annual.summary).toBeTruthy();
    expect(en.commands.hr.payroll.pit_annual.export).toBeTruthy();
    expect(en.commands.hr.payroll.pit_finalization.batch_issue_03).toBeTruthy();

    const componentSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'hr-pit-annual-pack-card.tsx'),
      'utf8',
    );
    expect(componentSrc).not.toContain('\u2014');
    expect(componentSrc).not.toContain('\u2013');
  });
});
