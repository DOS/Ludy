// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 1 (#9732, Refs #9731): UI unit & SSR rendering tests for standalone milestone billing,
// manager-only Cash-Loop summary per currency, decimal.js input validation, and i18n/error-code parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectBudgetSummary,
  ProjectMilestone,
  ProjectMilestoneBillingSummary,
} from '@ludy/kernel-contract';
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

const { ProjectBudgetCard } = await import('../src/components/projects/project-budget-card.tsx');
const {
  ProjectMilestonesStrip,
  isValidMilestoneBillableInput,
  isValidMilestoneNonNegMoneyInput,
  validateMilestoneBillingForm,
} = await import('../src/components/project-milestones-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const emptyBudgetSummary: ProjectBudgetSummary = {
  billingMode: null,
  currency: 'VND',
  budgetAmount: null,
  spentAmount: '0.00',
  unbilledAmount: '0.00',
  remainingAmount: null,
  burnPct: null,
  budgetHours: null,
  hoursUsed: '0.00',
  remainingHours: null,
  hoursBurnPct: null,
  status: 'none',
  hasBudget: false,
};

const multiCurrencyCashLoop: ProjectMilestoneBillingSummary = {
  hasBillableMilestones: true,
  totalBillableMilestones: 3,
  overdueCount: 1,
  readyForAcceptanceCount: 1,
  currencies: [
    {
      currency: 'VND',
      milestoneCount: 2,
      plannedBillableAmount: '50000000.0000',
      pendingAcceptanceAmount: '20000000.0000',
      acceptedUnbilledAmount: '5000000.0000',
      billedAmount: '25000000.0000',
      collectedAmount: '10000000.0000',
      cashGapAmount: '15000000.0000',
      collectionPct: '20.0',
      overdueCount: 1,
      readyForAcceptanceCount: 1,
    },
    {
      currency: 'USD',
      milestoneCount: 1,
      plannedBillableAmount: '2000.0000',
      pendingAcceptanceAmount: '0.0000',
      acceptedUnbilledAmount: '0.0000',
      billedAmount: '2000.0000',
      collectedAmount: '2000.0000',
      cashGapAmount: '0.0000',
      collectionPct: '100.0',
      overdueCount: 0,
      readyForAcceptanceCount: 0,
    },
  ],
};

describe('Wave 28A Slice 1 UI: milestone billing validation, Cash-Loop card & redaction (#9732)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('validates billable, billed, and collected amounts strictly with decimal.js bounds', () => {
    expect(isValidMilestoneBillableInput('')).toBe(true);
    expect(isValidMilestoneBillableInput('25000000')).toBe(true);
    expect(isValidMilestoneBillableInput('1250.5555')).toBe(true);
    expect(isValidMilestoneBillableInput('0')).toBe(false);
    expect(isValidMilestoneBillableInput('-100')).toBe(false);
    expect(isValidMilestoneBillableInput('10.12345')).toBe(false);

    expect(isValidMilestoneNonNegMoneyInput('')).toBe(true);
    expect(isValidMilestoneNonNegMoneyInput('0')).toBe(true);
    expect(isValidMilestoneNonNegMoneyInput('-1')).toBe(false);

    expect(
      validateMilestoneBillingForm({
        billingStatus: 'partially_collected',
        billedAmount: '25000000',
        collectedAmount: '10000000',
        billableAmount: '25000000',
      }),
    ).toBe(true);

    // Partial collection must be strictly less than billedAmount and > 0
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'partially_collected',
        billedAmount: '25000000',
        collectedAmount: '25000000',
        billableAmount: '25000000',
      }),
    ).toBe(false);
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'partially_collected',
        billedAmount: '25000000',
        collectedAmount: '0',
        billableAmount: '25000000',
      }),
    ).toBe(false);

    // Invoiced rejects collectedAmount > 0 (must use partially_collected or collected)
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'invoiced',
        billedAmount: '25000000',
        collectedAmount: '1000000',
        billableAmount: '25000000',
      }),
    ).toBe(false);
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'invoiced',
        billedAmount: '25000000',
        collectedAmount: '0',
        billableAmount: '25000000',
      }),
    ).toBe(true);

    // Collected requires exact equality with billedAmount
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'collected',
        billedAmount: '25000000',
        collectedAmount: '10000000',
        billableAmount: '25000000',
      }),
    ).toBe(false);
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'collected',
        billedAmount: '25000000',
        collectedAmount: '26000000',
        billableAmount: '25000000',
      }),
    ).toBe(false);
    expect(
      validateMilestoneBillingForm({
        billingStatus: 'collected',
        billedAmount: '25000000',
        collectedAmount: '',
        billableAmount: '25000000',
      }),
    ).toBe(true);
  });

  it('renders per-currency Milestone Cash-Loop block for managers (standalone even with no budget) and hides for non-managers', () => {
    const managerHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetCard
          summary={emptyBudgetSummary}
          milestoneBillingSummary={multiCurrencyCashLoop}
          canManage
        />,
      ),
    );
    expect(managerHtml).toContain('data-testid="project-milestone-cash-loop"');
    expect(managerHtml).toContain('data-testid="project-milestone-cash-loop-currency-VND"');
    expect(managerHtml).toContain('data-testid="project-milestone-cash-loop-currency-USD"');
    expect(managerHtml).toContain('50.000.000 VND');
    expect(managerHtml).toContain('15.000.000 VND');
    expect(managerHtml).toContain('2.000 USD');
    expect(managerHtml).toContain('1 quá hạn thu');
    expect(managerHtml).toContain('1 sẵn sàng nghiệm thu');

    // Non-manager gets zero cash-loop markup even if summary prop were passed (defense in depth)
    const memberHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBudgetCard
          summary={emptyBudgetSummary}
          milestoneBillingSummary={multiCurrencyCashLoop}
          canManage={false}
        />,
      ),
    );
    expect(memberHtml).toBe('');
  });

  it('keeps ProjectMilestonesStrip clean and free of billing money figures', () => {
    const ms: ProjectMilestone = {
      id: '01900000-0000-7000-8000-000000000901',
      projectId: '01900000-0000-7000-8000-000000000801',
      name: 'Giai đoạn 1',
      description: null,
      targetOn: '2026-12-20',
      status: 'open',
      sortKey: 'a0',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      taskCount: 4,
      doneTaskCount: 2,
      billableAmount: '25000000.0000',
      billingCurrency: 'VND',
      billingStatus: 'invoiced',
    };
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMilestonesStrip
          milestones={[ms]}
          selectedMilestoneId=""
          onSelectMilestoneId={() => undefined}
        />,
      ),
    );
    expect(html).toContain('Giai đoạn 1');
    expect(html).not.toContain('25.000.000');
    expect(html).not.toContain('25000000');
  });

  it('registers command labels, kernel error codes, and em-dash-free vi/en i18n copy', () => {
    expect(viMessages.commands.projects.milestone.update_billing).toBeTruthy();
    expect(en.commands.projects.milestone.update_billing).toBeTruthy();

    for (const code of [
      'MILESTONE_NOT_BILLABLE',
      'MILESTONE_BILLING_INVALID_AMOUNT',
      'MILESTONE_BILLING_LOCKED',
      'MILESTONE_BILLING_DELETE_BLOCKED',
    ] as const) {
      expect(KERNEL_ERROR_CODES).toContain(code);
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
      expect(en.kernelErrors.codes[code]).toBeTruthy();
      expect(viMessages.kernelErrors.codes[code]).not.toContain('\u2014');
      expect(en.kernelErrors.codes[code]).not.toContain('\u2014');
    }

    expect(viMessages.projects.budget.milestoneCashLoopTitle).not.toContain('\u2014');
    expect(en.projects.budget.milestoneCashLoopTitle).not.toContain('\u2014');
    expect(viMessages.projects.automations.proposals.actionType.create_milestone_invoice_draft).toBeTruthy();
    expect(en.projects.automations.proposals.actionType.create_milestone_invoice_draft).toBeTruthy();
  });
});
