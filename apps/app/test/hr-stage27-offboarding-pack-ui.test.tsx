// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 27 (S27-2, #8651): UI SSR, unique DOM id, mobile >=44px target, i18n parity, and safety tests
// for HrOffboardingPackCard on /hr/employees.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { HrOffboardingPackSummary } from '@ludy/kernel-contract';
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
        offboardingPack: {
          summary: vi.fn(),
          export: vi.fn(),
        },
      },
      offboarding: {
        settleAndClose: vi.fn(),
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

const { HrOffboardingPackCard } = await import('../src/components/hr/HrOffboardingPackCard.tsx');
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

const SAMPLE_SUMMARY: HrOffboardingPackSummary = {
  legalEntityId: '00000000-0000-7000-8000-000000000001',
  legalEntityName: 'Cong ty TNHH Ludy',
  month: '2026-08',
  ready: true,
  totalDepartingCount: 2,
  settledCount: 1,
  blockedCount: 1,
  readyToCloseCount: 1,
  totalFinalPayNet: '32000000',
  totalUnusedLeavePayout: '2500000',
  totalAdvanceClawback: '3000000',
  totalSeverance: '10000000',
  totalEstimatedSettlement: '12500000',
  certificate03IssuedCount: 1,
  d02DecreaseCount: 2,
  employees: [
    {
      employeeId: '00000000-0000-7000-8000-000000000101',
      displayName: 'Nguyễn Văn An',
      departmentName: 'Kỹ thuật',
      jobTitle: 'Kỹ sư',
      employeeStatus: 'active',
      endedOn: null,
      erased: false,
      unreturnedAssetsCount: 0,
      pendingTasksCount: 0,
      completedOrWaivedTasksCount: 4,
      pendingLeaveRequestsCount: 0,
      pendingAttendanceCorrectionsCount: 0,
      unconfirmedTimesheetsCount: 0,
      openSalaryAdvancesCount: 0,
      openSalaryAdvanceAmount: '0',
      blockingItemsCount: 0,
      blocked: false,
      unusedLeaveDays: '3',
      estimatedLeavePayoutAmount: '2500000',
      severanceAmount: '10000000',
      payrollGross: '20000000',
      payrollPit: '450000',
      payrollNet: '17450000',
      totalSettlementAmount: '12500000',
      certificate03Issued: false,
      pitAuthorizationStatus: 'not_applicable',
      d02DecreaseIncluded: false,
      eligibleToSettle: true,
    },
    {
      employeeId: '00000000-0000-7000-8000-000000000102',
      displayName: 'Trần Thị Bình',
      departmentName: 'Kinh doanh',
      jobTitle: 'Chuyên viên',
      employeeStatus: 'ended',
      endedOn: '2026-08-20',
      erased: false,
      unreturnedAssetsCount: 1,
      pendingTasksCount: 1,
      completedOrWaivedTasksCount: 2,
      pendingLeaveRequestsCount: 0,
      pendingAttendanceCorrectionsCount: 0,
      unconfirmedTimesheetsCount: 0,
      openSalaryAdvancesCount: 1,
      openSalaryAdvanceAmount: '3000000',
      blockingItemsCount: 3,
      blocked: true,
      unusedLeaveDays: '0',
      estimatedLeavePayoutAmount: '0',
      severanceAmount: '0',
      payrollGross: '16000000',
      payrollPit: '200000',
      payrollNet: '14550000',
      totalSettlementAmount: '0',
      certificate03Issued: true,
      pitAuthorizationStatus: 'not_applicable',
      d02DecreaseIncluded: true,
      eligibleToSettle: false,
    },
  ],
  warnings: [],
};

describe('HR Stage 27 (S27-2) HrOffboardingPackCard UI & i18n (#8651)', () => {
  it('renders required data-testids, unique hr-offboarding-pack-* DOM ids, 44px responsive targets, tabular-nums, and notice in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderLocale(
        <HrOffboardingPackCard
          orgSlug="acme"
          summaryOverride={SAMPLE_SUMMARY}
          entitiesOverride={[
            { id: '00000000-0000-7000-8000-000000000001', name: 'Tru so chinh' },
            { id: '00000000-0000-7000-8000-000000000002', name: 'Chi nhanh 2' },
          ]}
        />,
        locale,
      );
      expect(html).toContain('data-testid="hr-offboarding-pack-card"');
      expect(html).toContain('data-testid="hr-offboarding-pack-month"');
      expect(html).toContain('data-testid="hr-offboarding-pack-entity"');
      expect(html).toContain('id="hr-offboarding-pack-month"');
      expect(html).toContain('for="hr-offboarding-pack-month"');
      expect(html).toContain('id="hr-offboarding-pack-entity"');
      expect(html).toContain('for="hr-offboarding-pack-entity"');
      expect(html).toContain('id="hr-offboarding-pack-emp-00000000-0000-7000-8000-000000000101"');
      expect(html).toContain('data-testid="hr-offboarding-pack-download-btn"');
      expect(html).toContain('data-testid="hr-offboarding-pack-settle-open-btn"');
      expect(html).toContain('data-testid="hr-offboarding-pack-departing-badge"');
      expect(html).toContain('data-testid="hr-offboarding-pack-settled-badge"');
      expect(html).toContain('data-testid="hr-offboarding-pack-blocked-badge"');
      expect(html).toContain('data-testid="hr-offboarding-pack-d02-badge"');
      expect(html).toContain('data-testid="hr-offboarding-pack-cert03-badge"');
      expect(html).toContain('data-testid="hr-offboarding-pack-notice"');

      // 44px touch target + responsive text wrap + tabular-nums
      expect(html).toContain('min-h-11');
      expect(html).toContain('max-w-full');
      expect(html).toContain('max-sm:h-auto');
      expect(html).toContain('max-sm:whitespace-normal');
      expect(html).toContain('tabular-nums');

      const messages = locale === 'vi' ? viMessages : en;
      expect(html).toContain(messages.hrEmployees.offboardingPack.notSent);
      expect(html).toContain('Nguyễn Văn An');
      expect(html).toContain('Trần Thị Bình');
      expect(html).not.toContain('disabled=""');
    }
  });

  it('disables download and settle buttons when unready/empty and renders error container', () => {
    const emptyHtml = renderLocale(
      <HrOffboardingPackCard
        orgSlug="acme"
        summaryOverride={{
          ...SAMPLE_SUMMARY,
          ready: false,
          totalDepartingCount: 0,
          settledCount: 0,
          blockedCount: 0,
          readyToCloseCount: 0,
          d02DecreaseCount: 0,
          certificate03IssuedCount: 0,
          employees: [],
        }}
      />,
      'en',
    );
    expect(emptyHtml).toContain('disabled=""');
    expect(emptyHtml).toContain(en.hrEmployees.offboardingPack.notReadyHint.replace('{month}', '2026-08'));

    const errorHtml = renderLocale(
      <HrOffboardingPackCard
        orgSlug="acme"
        summaryOverride={SAMPLE_SUMMARY}
        errorOverride={new Error('Boom offboarding pack')}
      />,
      'vi',
    );
    expect(errorHtml).toContain('data-testid="hr-offboarding-pack-error"');
    expect(errorHtml).toContain('Boom offboarding pack');
  });

  it('keeps VI/EN i18n parity, zero em/en dashes, zero angle brackets in copy, and registers kernel error codes & commands', () => {
    const viPack = viMessages.hrEmployees.offboardingPack;
    const enPack = en.hrEmployees.offboardingPack;
    expect(collectLeafKeys(viPack).sort()).toEqual(collectLeafKeys(enPack).sort());

    const allStrings = [...collectLeafStrings(viPack), ...collectLeafStrings(enPack)];
    for (const s of allStrings) {
      expect(s.trim().length).toBeGreaterThan(0);
      expect(s).not.toContain('\u2014');
      expect(s).not.toContain('\u2013');
      expect(s).not.toContain('<');
      expect(s).not.toContain('>');
    }

    expect(KERNEL_ERROR_CODES).toContain('HR_OFFBOARDING_PACK_NOT_READY');
    expect(KERNEL_ERROR_CODES).toContain('HR_EMPLOYEE_LEGAL_ENTITY_MISMATCH');
    expect(viMessages.kernelErrors.codes.HR_OFFBOARDING_PACK_NOT_READY).toBeTruthy();
    expect(en.kernelErrors.codes.HR_OFFBOARDING_PACK_NOT_READY).toBeTruthy();
    expect(viMessages.kernelErrors.codes.HR_EMPLOYEE_LEGAL_ENTITY_MISMATCH).toBeTruthy();
    expect(en.kernelErrors.codes.HR_EMPLOYEE_LEGAL_ENTITY_MISMATCH).toBeTruthy();
    expect(viMessages.commands.hr.offboarding.settle_and_close).toBeTruthy();
    expect(en.commands.hr.offboarding.settle_and_close).toBeTruthy();
    expect(viMessages.commands.hr.payroll.offboarding_pack.summary).toBeTruthy();
    expect(viMessages.commands.hr.payroll.offboarding_pack.export).toBeTruthy();
    expect(en.commands.hr.payroll.offboarding_pack.summary).toBeTruthy();
    expect(en.commands.hr.payroll.offboarding_pack.export).toBeTruthy();

    const componentSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'hr', 'HrOffboardingPackCard.tsx'),
      'utf8',
    );
    expect(componentSrc).not.toContain('\u2014');
    expect(componentSrc).not.toContain('\u2013');
  });
});
