// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 1 (#9791, Refs #9790): UI unit & SSR rendering tests for ProjectRetainerPanel,
// decimal input validators, burn meter tones, manager-only redaction, and i18n/error-code parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectRetainerStatusResult } from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

const {
  ProjectRetainerPanel,
  isValidRetainerFeeAmountInput,
  isValidRetainerHoursCapInput,
  isValidRetainerRolloverCapInput,
  retainerBurnBarTone,
  retainerBurnBarWidthPct,
} = await import('../src/components/projects/project-retainer-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000291';

const managerStatusFixture: ProjectRetainerStatusResult = {
  projectId: PROJECT_ID,
  projectName: 'SEO Retainer Agency',
  billingMode: 'retainer',
  canManage: true,
  configured: true,
  config: {
    cadence: 'monthly',
    hoursCap: '40.00',
    feeAmount: '15000000.0000',
    feeCurrency: 'VND',
    rolloverMode: 'carry_unused',
    rolloverCapHours: '10.00',
    autoRollover: true,
    nextCycleOn: '2026-07-01',
    renewalOn: '2026-06-25',
    templateIds: [],
  },
  currentCycle: {
    periodKey: '2026-06',
    startOn: '2026-06-01',
    endOn: '2026-06-30',
    nextCycleOn: '2026-07-01',
    milestoneId: '00000000-0000-4000-8000-000000000292',
    hoursCap: '40.00',
    carryInHours: '5.00',
    effectiveCapHours: '45.00',
    billableMinutes: 2160,
    nonBillableMinutes: 60,
    usedBillableHours: '36.00',
    usedNonBillableHours: '1.00',
    remainingHours: '9.00',
    overageHours: '0.00',
    burnPct: '80.0',
    burnStatus: 'warning_80',
    daysUntilRenewal: 5,
    renewalStatus: 'urgent_7',
  },
  cycles: [
    {
      milestoneId: '00000000-0000-4000-8000-000000000292',
      name: 'Kỳ 2026-06',
      periodKey: '2026-06',
      startOn: '2026-06-01',
      endOn: '2026-06-30',
      status: 'open',
      hoursCapSnapshot: '40.00',
      carryInHours: '5.00',
      usedBillableHours: '36.00',
      taskCount: 8,
      doneTaskCount: 5,
      billableAmount: '15000000.0000',
      billingCurrency: 'VND',
      billingStatus: 'invoiced',
      billingDueOn: '2026-06-30',
      billedAmount: '15000000.0000',
      collectedAmount: null,
      invoiceRef: 'HD-RET-2026-06',
    },
  ],
};

describe('Wave 29D Slice 1 UI: ProjectRetainerPanel validators, SSR rendering & redaction (#9791)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('validates retainer decimal inputs and burn bar helpers strictly without float drift', () => {
    expect(isValidRetainerHoursCapInput('')).toBe(true);
    expect(isValidRetainerHoursCapInput('40')).toBe(true);
    expect(isValidRetainerHoursCapInput('40.25')).toBe(true);
    expect(isValidRetainerHoursCapInput('0')).toBe(false);
    expect(isValidRetainerHoursCapInput('-5')).toBe(false);
    expect(isValidRetainerHoursCapInput('10.123')).toBe(false);

    expect(isValidRetainerRolloverCapInput('')).toBe(true);
    expect(isValidRetainerRolloverCapInput('0')).toBe(true);
    expect(isValidRetainerRolloverCapInput('10.5')).toBe(true);
    expect(isValidRetainerRolloverCapInput('-1')).toBe(false);

    expect(isValidRetainerFeeAmountInput('')).toBe(true);
    expect(isValidRetainerFeeAmountInput('15000000')).toBe(true);
    expect(isValidRetainerFeeAmountInput('1500.2555')).toBe(true);
    expect(isValidRetainerFeeAmountInput('0')).toBe(false);
    expect(isValidRetainerFeeAmountInput('10.12345')).toBe(false);

    expect(retainerBurnBarWidthPct(null)).toBe('0');
    expect(retainerBurnBarWidthPct('80.0')).toBe('80.0');
    expect(retainerBurnBarWidthPct('135.4')).toBe('100');
    expect(retainerBurnBarTone('healthy')).toBe('bg-primary');
    expect(retainerBurnBarTone('warning_80')).toBe('bg-warning');
    expect(retainerBurnBarTone('over_100')).toBe('bg-destructive');
  });

  it('renders manager view with fee badge, carry-in badge, warning_80 burn bar, renewal countdown, and Wave 28A cycle billing badge', () => {
    const html = renderToStaticMarkup(
      wrap('vi', <ProjectRetainerPanel projectId={PROJECT_ID} canManage initialStatus={managerStatusFixture} />),
    );
    expect(html).toContain('data-testid="project-retainer-panel"');
    expect(html).toContain('data-testid="retainer-edit-config-btn"');
    expect(html).toContain('data-testid="retainer-cadence-badge"');
    expect(html).toContain('data-testid="retainer-fee-badge"');
    expect(html).toContain('15.000.000 VND');
    expect(html).toContain('data-testid="retainer-carry-in-badge"');
    expect(html).toContain('data-testid="retainer-burn-status-badge"');
    expect(html).toContain('data-testid="retainer-renewal-badge"');
    expect(html).toContain('data-testid="retainer-burn-bar-fill"');
    expect(html).toContain('bg-warning');
    expect(html).toContain('data-testid="retainer-cycle-billing-badge-2026-06"');
    expect(html).toContain('Đã lập hóa đơn');
    expect(html).not.toContain('\u2014');
  });

  it('renders redacted non-manager view without config button or financial fee/billing leaks', () => {
    const redactedFixture: ProjectRetainerStatusResult = {
      ...managerStatusFixture,
      canManage: false,
      config: {
        ...managerStatusFixture.config,
        feeAmount: null,
        feeCurrency: null,
      },
      currentCycle: {
        ...managerStatusFixture.currentCycle!,
        usedBillableHours: '50.00',
        remainingHours: '-5.00',
        overageHours: '5.00',
        burnPct: '111.1',
        burnStatus: 'over_100',
      },
      cycles: [
        {
          ...managerStatusFixture.cycles[0]!,
          billableAmount: null,
          billingCurrency: null,
          billingStatus: null,
          billingDueOn: null,
          billedAmount: null,
          collectedAmount: null,
          invoiceRef: null,
        },
      ],
    };

    const html = renderToStaticMarkup(
      wrap('en', <ProjectRetainerPanel projectId={PROJECT_ID} canManage={false} initialStatus={redactedFixture} />),
    );
    expect(html).not.toContain('data-testid="retainer-edit-config-btn"');
    expect(html).not.toContain('data-testid="retainer-fee-badge"');
    expect(html).not.toContain('15,000,000');
    expect(html).not.toContain('HD-RET-2026-06');
    expect(html).toContain('data-testid="retainer-burn-over-alert"');
    expect(html).toContain('bg-destructive');
    expect(html).toContain('Managers only');
  });

  it('registers all Wave 29D error codes and command labels in both Vietnamese and English catalogs', () => {
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_RETAINER_INVALID_CONFIG');
    expect(KERNEL_ERROR_CODES).toContain('PROJECT_RETAINER_TEMPLATE_NOT_FOUND');
    expect(viMessages.kernelErrors.codes.PROJECT_RETAINER_INVALID_CONFIG).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_RETAINER_TEMPLATE_NOT_FOUND).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_RETAINER_INVALID_CONFIG).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_RETAINER_TEMPLATE_NOT_FOUND).toBeTruthy();
    expect(viMessages.commands.projects.retainer.status).toBeTruthy();
    expect(viMessages.commands.projects.retainer.update_config).toBeTruthy();
    expect(en.commands.projects.retainer.status).toBeTruthy();
    expect(en.commands.projects.retainer.update_config).toBeTruthy();
  });
});
