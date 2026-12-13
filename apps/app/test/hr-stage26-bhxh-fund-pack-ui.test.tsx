// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 26 (S26-2, #8609): UI SSR, mobile >=44px target, i18n parity, and safety tests
// for HrBhxhFundPackCard on /hr/declarations.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrBhxhPackSummary } from '@ludy/kernel-contract';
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
        bhxhPack: {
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

const { HrBhxhFundPackCard } = await import('../src/components/hr-bhxh-fund-pack-card.tsx');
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

function collectLeafStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (obj && typeof obj === 'object') {
    return Object.values(obj).flatMap(collectLeafStrings);
  }
  return [];
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return prefix ? [prefix] : [];
  return Object.entries(obj).flatMap(([k, v]) => {
    const next = prefix ? `${prefix}.${k}` : k;
    return typeof v === 'string' ? [next] : collectLeafKeys(v, next);
  });
}

const MATCHED_BHXH_SUMMARY: HrBhxhPackSummary = {
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  legalEntityName: 'Cong ty TNHH Ludy',
  month: '2026-08',
  regime: 'tt99',
  ready: true,
  approvedRunCount: 1,
  glAvailable: true,
  glAllMatched: true,
  fundRows: [
    {
      accountCode: '3383',
      accountLabel: 'Bao hiem xa hoi (BHXH)',
      employeeAmount: '1600000',
      employerAmount: '3500000',
      expectedTotal: '5100000',
      glCredit: '5100000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
    {
      accountCode: '3384',
      accountLabel: 'Bao hiem y te (BHYT)',
      employeeAmount: '300000',
      employerAmount: '600000',
      expectedTotal: '900000',
      glCredit: '900000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
    {
      accountCode: '3386',
      accountLabel: 'Bao hiem that nghiep (BHTN)',
      employeeAmount: '200000',
      employerAmount: '200000',
      expectedTotal: '400000',
      glCredit: '400000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
    {
      accountCode: '3382',
      accountLabel: 'Kinh phi cong doan (KPCD)',
      employeeAmount: '0',
      employerAmount: '400000',
      expectedTotal: '400000',
      glCredit: '400000',
      glDebit: '0',
      variance: '0',
      matched: true,
    },
  ],
  expectedSocialTotal: '5100000',
  expectedHealthTotal: '900000',
  expectedUnemploymentTotal: '400000',
  expectedUnionTotal: '400000',
  expected338xTotal: '6800000',
  expectedBhxhC12Total: '6400000',
  gl338xCreditTotal: '6800000',
  gl338xDebitTotal: '0',
  glVarianceTotal: '0',
  c12Imported: true,
  c12Status: 'confirmed',
  c12RecordId: '00000000-0000-7000-8000-000000000099',
  c12MatchedCount: 4,
  c12DiffCount: 0,
  c12TotalWage: '20000000',
  c12TotalEmployeeContrib: '2100000',
  c12TotalEmployerContrib: '4300000',
  ludyC12TotalWage: '20000000',
  ludyC12TotalEmployeeContrib: '2100000',
  ludyC12TotalEmployerContrib: '4300000',
  c12WageDiff: '0',
  c12EmployeeContribDiff: '0',
  c12EmployerContribDiff: '0',
  d02EmployeeCount: 4,
  d02MovementCount: 2,
  tk1tsTotalCount: 4,
  tk1tsReadyCount: 3,
  tk1tsMissingCount: 1,
  warnings: [],
};

describe('HR Stage 26 (S26-2) HrBhxhFundPackCard UI & i18n (#8609)', () => {
  it('renders required data-testids, unique DOM ids, 44px responsive targets, tabular-nums, and notice in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <HrBhxhFundPackCard
          orgSlug="acme"
          summaryOverride={MATCHED_BHXH_SUMMARY}
          entitiesOverride={[
            { id: '00000000-0000-7000-8000-000000000001', name: 'Tru so chinh' },
            { id: '00000000-0000-7000-8000-000000000002', name: 'Chi nhanh TT99' },
          ]}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-bhxh-pack-card"');
      expect(html).toContain('data-testid="hr-bhxh-pack-month"');
      expect(html).toContain('data-testid="hr-bhxh-pack-entity"');
      expect(html).toContain('id="hr-bhxh-pack-month"');
      expect(html).toContain('for="hr-bhxh-pack-month"');
      expect(html).toContain('id="hr-bhxh-pack-entity"');
      expect(html).toContain('for="hr-bhxh-pack-entity"');
      expect(html).toContain('data-testid="hr-bhxh-pack-download-btn"');
      expect(html).toContain('data-testid="hr-bhxh-pack-d02-badge"');
      expect(html).toContain('data-testid="hr-bhxh-pack-tk1ts-badge"');
      expect(html).toContain('data-testid="hr-bhxh-pack-gl-badge"');
      expect(html).toContain('data-testid="hr-bhxh-pack-c12-badge"');
      expect(html).toContain('data-testid="hr-bhxh-pack-notice"');

      // 44px touch target + responsive text wrap + tabular-nums
      expect(html).toContain('min-h-11');
      expect(html).toContain('max-w-full');
      expect(html).toContain('max-sm:h-auto');
      expect(html).toContain('max-sm:whitespace-normal');
      expect(html).toContain('tabular-nums');

      const messages = locale === 'vi' ? viMessages : en;
      expect(html).toContain(messages.hrDeclarations.bhxhPack.notSent);
      expect(html).toContain(messages.hrDeclarations.bhxhPack.glTieOutMatch);
      expect(html).toContain('TT99');
      expect(html).toContain('3386');
      expect(html).not.toContain('disabled=""');
    }
  });

  it('renders GL mismatch, C12 diff badge, unready disabled download, and error container', () => {
    const mismatchHtml = renderLocale(
      <HrBhxhFundPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_BHXH_SUMMARY,
          glAllMatched: false,
          c12DiffCount: 2,
        }}
      />,
      'vi',
    );
    expect(mismatchHtml).toContain(viMessages.hrDeclarations.bhxhPack.glTieOutMismatch);
    expect(mismatchHtml).toContain('C12 lệch 2 dòng');

    const unreadyHtml = renderLocale(
      <HrBhxhFundPackCard
        orgSlug="acme"
        summaryOverride={{
          ...MATCHED_BHXH_SUMMARY,
          ready: false,
          approvedRunCount: 0,
          d02MovementCount: 0,
          c12Imported: false,
          c12Status: 'none',
        }}
      />,
      'en',
    );
    expect(unreadyHtml).toContain('disabled=""');
    expect(unreadyHtml).toContain(en.hrDeclarations.bhxhPack.c12BadgeMissing);

    const errorHtml = renderLocale(
      <HrBhxhFundPackCard
        orgSlug="acme"
        summaryOverride={MATCHED_BHXH_SUMMARY}
        errorOverride={new Error('Boom bhxh pack')}
      />,
      'vi',
    );
    expect(errorHtml).toContain('data-testid="hr-bhxh-pack-error"');
    expect(errorHtml).toContain('Boom bhxh pack');
  });

  it('keeps VI/EN i18n parity, zero em/en dashes, zero angle brackets in copy, and registers kernel error code & commands', () => {
    const viPack = viMessages.hrDeclarations.bhxhPack;
    const enPack = en.hrDeclarations.bhxhPack;
    expect(collectLeafKeys(viPack).sort()).toEqual(collectLeafKeys(enPack).sort());

    const allStrings = [...collectLeafStrings(viPack), ...collectLeafStrings(enPack)];
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toContain('\u2014');
      expect(s).not.toContain('\u2013');
      expect(s).not.toContain('<');
      expect(s).not.toContain('>');
    }

    expect(KERNEL_ERROR_CODES).toContain('HR_BHXH_PACK_NOT_READY');
    expect(viMessages.kernelErrors.codes.HR_BHXH_PACK_NOT_READY).toBeTruthy();
    expect(en.kernelErrors.codes.HR_BHXH_PACK_NOT_READY).toBeTruthy();
    expect(viMessages.commands.hr.payroll.bhxh_pack.summary).toBeTruthy();
    expect(viMessages.commands.hr.payroll.bhxh_pack.export).toBeTruthy();
    expect(en.commands.hr.payroll.bhxh_pack.summary).toBeTruthy();
    expect(en.commands.hr.payroll.bhxh_pack.export).toBeTruthy();

    const componentSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'hr-bhxh-fund-pack-card.tsx'),
      'utf8',
    );
    expect(componentSrc).not.toContain('\u2014');
    expect(componentSrc).not.toContain('\u2013');
  });
});
