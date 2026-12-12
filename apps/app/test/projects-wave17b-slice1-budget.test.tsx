// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 1 (Refs #8346, Refs #8338): Unit tests for decimal.js computeProjectBudgetSummary
// edge cases and SSR rendering tests for ProjectBudgetCard, ProjectBudgetPill, and ProjectBudgetSection.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectBudgetSummary } from '@ludy/kernel-contract';
import { computeProjectBudgetSummary, effectiveProjectBudgetBurnFloorInt } from '@ludy/l10n-vn';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: queryClientState.current,
    errorMessage: String,
  };
});

const {
  ProjectBudgetCard,
  ProjectBudgetPill,
  ProjectBudgetSection,
  budgetBurnBarTone,
  budgetBurnBarWidthPct,
  isValidBudgetAmountInput,
  isValidBudgetHoursInput,
} = await import('../src/components/projects/project-budget-card.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

describe('computeProjectBudgetSummary (decimal.js exact math)', () => {
  it('returns status=none and null burn percentages when no budget is configured', () => {
    const summary = computeProjectBudgetSummary(
      { billingMode: null, budgetAmount: null, budgetCurrency: 'VND', budgetHours: null },
      [{ durationMinutes: 90, billable: true, hourlyRate: '200000.00' }],
    );
    expect(summary).toEqual({
      billingMode: null,
      currency: 'VND',
      budgetAmount: null,
      spentAmount: '300000.00',
      unbilledAmount: '300000.00',
      remainingAmount: null,
      burnPct: null,
      budgetHours: null,
      hoursUsed: '1.50',
      remainingHours: null,
      hoursBurnPct: null,
      status: 'none',
      hasBudget: false,
    });
  });

  it('handles budget = 0 safely without dividing by zero', () => {
    const summary = computeProjectBudgetSummary(
      { billingMode: 'fixed_fee', budgetAmount: '0', budgetCurrency: 'VND', budgetHours: '0' },
      [{ durationMinutes: 60, billable: true, hourlyRate: '500000.00' }],
    );
    expect(summary.budgetAmount).toBe('0.00');
    expect(summary.budgetHours).toBe('0.00');
    expect(summary.burnPct).toBeNull();
    expect(summary.hoursBurnPct).toBeNull();
    expect(summary.remainingAmount).toBe('-500000.00');
    expect(summary.remainingHours).toBe('-1.00');
    expect(summary.status).toBe('none');
    expect(summary.hasBudget).toBe(true);
  });

  it('handles exact 80%, 79.99%, exact 100%, and over 100% thresholds cleanly', () => {
    const at7999 = computeProjectBudgetSummary(
      { billingMode: 'fixed_fee', budgetAmount: '10000.00', budgetCurrency: 'USD', budgetHours: null },
      [{ durationMinutes: 60, billable: true, hourlyRate: '7999.00' }],
    );
    expect(at7999.burnPct).toBe('80.0');
    expect(at7999.status).toBe('healthy');

    const exact80 = computeProjectBudgetSummary(
      { billingMode: 'fixed_fee', budgetAmount: '10000.00', budgetCurrency: 'USD', budgetHours: null },
      [{ durationMinutes: 60, billable: true, hourlyRate: '8000.00' }],
    );
    expect(exact80.burnPct).toBe('80.0');
    expect(exact80.remainingAmount).toBe('2000.00');
    expect(exact80.status).toBe('warning_80');
    expect(effectiveProjectBudgetBurnFloorInt(exact80)).toBe(80);

    // 99.96% rounds to '100.0' display string, but status stays warning_80 and floor int caps at 99.
    const near100 = computeProjectBudgetSummary(
      { billingMode: 'fixed_fee', budgetAmount: '10000.00', budgetCurrency: 'USD', budgetHours: null },
      [{ durationMinutes: 60, billable: true, hourlyRate: '9996.00' }],
    );
    expect(near100.status).toBe('warning_80');
    expect(effectiveProjectBudgetBurnFloorInt(near100)).toBe(99);

    const exact100 = computeProjectBudgetSummary(
      { billingMode: 'retainer', budgetAmount: '10000.00', budgetCurrency: 'USD', budgetHours: null },
      [{ durationMinutes: 60, billable: true, hourlyRate: '10000.00' }],
    );
    expect(exact100.burnPct).toBe('100.0');
    expect(exact100.remainingAmount).toBe('0.00');
    expect(exact100.status).toBe('over_100');
    expect(effectiveProjectBudgetBurnFloorInt(exact100)).toBe(100);

    const over150 = computeProjectBudgetSummary(
      { billingMode: 'time_and_materials', budgetAmount: '1000.00', budgetCurrency: 'EUR', budgetHours: null },
      [{ durationMinutes: 90, billable: true, hourlyRate: '1000.00' }],
    );
    expect(over150.spentAmount).toBe('1500.00');
    expect(over150.remainingAmount).toBe('-500.00');
    expect(over150.burnPct).toBe('150.0');
    expect(over150.status).toBe('over_100');
    expect(effectiveProjectBudgetBurnFloorInt(over150)).toBe(150);
  });

  it('computes fractional hours and rates with zero float drift and ignores non-billable or running entries', () => {
    const summary = computeProjectBudgetSummary(
      { billingMode: 'time_and_materials', budgetAmount: '50000000.00', budgetCurrency: 'VND', budgetHours: '10.00' },
      [
        { durationMinutes: 20, billable: true, hourlyRate: '100000.00' }, // 33333.33
        { durationMinutes: 40, billable: true, hourlyRate: '100000.00' }, // 66666.67
        { durationMinutes: 13, billable: true, hourlyRate: '333333.33' }, // 72222.22
        { durationMinutes: 300, billable: false, hourlyRate: '999999.00' }, // ignored
        { durationMinutes: null, billable: true, hourlyRate: '999999.00' }, // running, ignored
      ],
    );
    expect(summary.spentAmount).toBe('172222.22');
    expect(summary.unbilledAmount).toBe('172222.22');
    expect(summary.remainingAmount).toBe('49827777.78');
    expect(summary.hoursUsed).toBe('1.22');
    expect(summary.hoursBurnPct).toBe('12.2');
    expect(summary.status).toBe('healthy');
  });

  it('escalates status to warning_80 / over_100 when hours burn crosses thresholds even if amount is under', () => {
    const summary = computeProjectBudgetSummary(
      { billingMode: 'retainer', budgetAmount: '100000000.00', budgetCurrency: 'VND', budgetHours: '10.00' },
      [{ durationMinutes: 600, billable: true, hourlyRate: '100000.00' }],
    );
    expect(summary.burnPct).toBe('1.0');
    expect(summary.hoursBurnPct).toBe('100.0');
    expect(summary.status).toBe('over_100');
  });
});

describe('ProjectBudgetCard, ProjectBudgetPill, and ProjectBudgetSection SSR rendering', () => {
  const sampleWarnSummary: ProjectBudgetSummary = {
    billingMode: 'fixed_fee',
    currency: 'VND',
    budgetAmount: '50000000.00',
    spentAmount: '42500000.00',
    unbilledAmount: '42500000.00',
    remainingAmount: '7500000.00',
    burnPct: '85.0',
    budgetHours: '80.00',
    hoursUsed: '64.50',
    remainingHours: '15.50',
    hoursBurnPct: '80.6',
    status: 'warning_80',
    hasBudget: true,
  };

  it('renders ProjectBudgetCard in Vietnamese and English with semantic tokens and tabular-nums', () => {
    const viHtml = renderToStaticMarkup(wrap('vi', <ProjectBudgetCard summary={sampleWarnSummary} canManage onEdit={() => undefined} />));
    expect(viHtml).toContain('data-testid="project-budget-card"');
    expect(viHtml).toContain('Trọn gói');
    expect(viHtml).toContain('42.500.000 VND');
    expect(viHtml).toContain('50.000.000 VND');
    expect(viHtml).toContain('7.500.000 VND');
    expect(viHtml).toContain('bg-warning');
    expect(viHtml).toContain('role="progressbar"');
    expect(viHtml).toContain('tabular-nums');
    expect(viHtml).not.toContain('title=');

    const enHtml = renderToStaticMarkup(wrap('en', <ProjectBudgetCard summary={sampleWarnSummary} canManage={false} />));
    expect(enHtml).toContain('Fixed fee');
    expect(enHtml).toContain('42,500,000 VND');
    expect(enHtml).toContain('Near limit (80%+)');
    expect(enHtml).not.toContain('data-testid="project-budget-edit-btn"');
  });

  it('renders destructive over-budget state cleanly', () => {
    const overSummary: ProjectBudgetSummary = {
      ...sampleWarnSummary,
      billingMode: 'retainer',
      spentAmount: '60000000.00',
      unbilledAmount: '60000000.00',
      remainingAmount: '-10000000.00',
      burnPct: '120.0',
      status: 'over_100',
    };
    const html = renderToStaticMarkup(wrap('vi', <ProjectBudgetCard summary={overSummary} />));
    expect(html).toContain('Định kỳ tháng');
    expect(html).toContain('Vượt dự toán');
    expect(html).toContain('10.000.000 VND');
    expect(html).toContain('bg-destructive');
    expect(html).toContain('width:100%');
  });

  it('keeps zero extra chrome when no budget is configured', () => {
    const emptySummary = computeProjectBudgetSummary(
      { billingMode: null, budgetAmount: null, budgetCurrency: 'VND', budgetHours: null },
      [],
    );
    expect(renderToStaticMarkup(wrap('vi', <ProjectBudgetCard summary={emptySummary} />))).toBe('');
    expect(renderToStaticMarkup(wrap('vi', <ProjectBudgetPill summary={emptySummary} />))).toBe('');
    expect(
      renderToStaticMarkup(
        wrap('vi', <ProjectBudgetSection projectId="00000000-0000-4000-8000-000000000001" summary={emptySummary} canManage={false} />),
      ),
    ).toBe('');

    const managerTriggerHtml = renderToStaticMarkup(
      wrap('vi', <ProjectBudgetSection projectId="00000000-0000-4000-8000-000000000001" summary={emptySummary} canManage />),
    );
    expect(managerTriggerHtml).toContain('data-testid="project-budget-configure-btn"');
    expect(managerTriggerHtml).toContain('Đặt dự toán');
    expect(managerTriggerHtml).not.toContain('data-testid="project-budget-card"');

    const pillHtml = renderToStaticMarkup(wrap('vi', <ProjectBudgetPill summary={sampleWarnSummary} onClick={() => undefined} />));
    expect(pillHtml).toContain('data-testid="project-budget-pill"');
    expect(pillHtml).toContain('Dự toán 85%');
  });

  it('validates budget input patterns and clamps bar width/tones accurately', () => {
    expect(isValidBudgetAmountInput('')).toBe(true);
    expect(isValidBudgetAmountInput('50000000.50')).toBe(true);
    expect(isValidBudgetAmountInput('-100')).toBe(false);
    expect(isValidBudgetAmountInput('12.345')).toBe(false);
    expect(isValidBudgetHoursInput('120.25')).toBe(true);
    expect(isValidBudgetHoursInput('abc')).toBe(false);
    expect(budgetBurnBarWidthPct(null)).toBe('0');
    expect(budgetBurnBarWidthPct('150.0')).toBe('100');
    expect(budgetBurnBarWidthPct('45.5')).toBe('45.5');
    expect(budgetBurnBarTone('50.0', 'healthy')).toBe('bg-primary');
    expect(budgetBurnBarTone('80.0', 'warning_80')).toBe('bg-warning');
    expect(budgetBurnBarTone('100.0', 'over_100')).toBe('bg-destructive');
  });
});
