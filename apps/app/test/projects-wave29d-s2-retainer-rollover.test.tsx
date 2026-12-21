// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 2 (#9792, Refs #9790): UI unit & SSR rendering tests for:
//   - Manual "Tạo kỳ mới" rollover button & pure decimal.js rollover preview helpers
//   - Per-cycle "Nghiệm thu & Thu tiền" Wave 28A handoff button (manager-only, hidden for non-managers)
//   - Retainer period badge rendering on ProjectMilestonesStrip
//   - Command label & i18n catalog parity (vi & en, zero em dashes).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectMilestone, ProjectRetainerStatusResult } from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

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
  buildRetainerRolloverPreview,
  resolveDefaultRolloverTargetDate,
} = await import('../src/components/projects/project-retainer-panel.tsx');
const { ProjectMilestonesStrip } = await import('../src/components/project-milestones-panel.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      <TooltipProvider>{node}</TooltipProvider>
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000292';
const MILESTONE_ID = '00000000-0000-4000-8000-000000000293';
const TPL_1 = '00000000-0000-4000-8000-000000000294';
const TPL_2 = '00000000-0000-4000-8000-000000000295';

const baseStatusFixture: ProjectRetainerStatusResult = {
  projectId: PROJECT_ID,
  projectName: 'Agency SEO Retainer',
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
    renewalOn: '2026-12-31',
    templateIds: [TPL_1, TPL_2],
  },
  currentCycle: {
    periodKey: '2026-06',
    startOn: '2026-06-01',
    endOn: '2026-06-30',
    nextCycleOn: '2026-07-01',
    milestoneId: MILESTONE_ID,
    hoursCap: '40.00',
    carryInHours: '5.00',
    effectiveCapHours: '45.00',
    billableMinutes: 1800,
    nonBillableMinutes: 60,
    usedBillableHours: '30.00',
    usedNonBillableHours: '1.00',
    remainingHours: '15.00',
    overageHours: '0.00',
    burnPct: '66.7',
    burnStatus: 'healthy',
    daysUntilRenewal: 180,
    renewalStatus: 'none',
  },
  cycles: [
    {
      milestoneId: MILESTONE_ID,
      name: 'Gói định kỳ 2026-06',
      periodKey: '2026-06',
      startOn: '2026-06-01',
      endOn: '2026-06-30',
      status: 'open',
      hoursCapSnapshot: '40.00',
      carryInHours: '5.00',
      usedBillableHours: '30.00',
      taskCount: 2,
      doneTaskCount: 1,
      billableAmount: '15000000.0000',
      billingCurrency: 'VND',
      billingStatus: 'none',
      billingDueOn: '2026-06-30',
      billedAmount: null,
      collectedAmount: null,
      invoiceRef: null,
    },
  ],
};

describe('Wave 29D Slice 2 UI: Retainer rollover preview, Wave 28A handoff & period badges (#9792)', () => {
  beforeEach(() => {
    queryClientState.current.clear();
  });

  it('computes default target date and decimal.js rollover preview with carry-in cap and renewal block', () => {
    // Current cycle already materialized -> defaults to config.nextCycleOn ('2026-07-01')
    expect(resolveDefaultRolloverTargetDate(baseStatusFixture)).toBe('2026-07-01');

    // Preview for 2026-07: effectiveCap 45h - used 30h = 15h unused, clamped to rolloverCapHours 10.00h
    const julPreview = buildRetainerRolloverPreview(baseStatusFixture, '2026-07-01');
    expect(julPreview).not.toBeNull();
    expect(julPreview?.window.periodKey).toBe('2026-07');
    expect(julPreview?.carryInHours).toBe('10.00');
    expect(julPreview?.feeAmount).toBe('15000000.0000');
    expect(julPreview?.templateCount).toBe(2);
    expect(julPreview?.alreadyExists).toBe(false);
    expect(julPreview?.overlapsExisting).toBe(false);
    expect(julPreview?.renewalBlocked).toBe(false);

    // Switching cadence to quarterly while 2026-06 already exists flags overlapsExisting on 2026-Q2
    const quarterlySwitchStatus: ProjectRetainerStatusResult = {
      ...baseStatusFixture,
      config: { ...baseStatusFixture.config, cadence: 'quarterly' },
    };
    const q2Overlap = buildRetainerRolloverPreview(quarterlySwitchStatus, '2026-05-15');
    expect(q2Overlap?.window.periodKey).toBe('2026-Q2');
    expect(q2Overlap?.overlapsExisting).toBe(true);

    // Preview for already-existing period flags alreadyExists
    const junPreview = buildRetainerRolloverPreview(baseStatusFixture, '2026-06-15');
    expect(junPreview?.alreadyExists).toBe(true);
    expect(junPreview?.carryInHours).toBe('5.00');

    // Preview past renewalOn flags renewalBlocked
    const expiredPreview = buildRetainerRolloverPreview(baseStatusFixture, '2027-01-01');
    expect(expiredPreview?.renewalBlocked).toBe(true);

    // Unmaterialized current cycle defaults to currentCycle.startOn and does not carry in from an unmaterialized cycle
    const unmaterialized: ProjectRetainerStatusResult = {
      ...baseStatusFixture,
      currentCycle: { ...baseStatusFixture.currentCycle!, milestoneId: null },
      cycles: [],
    };
    expect(resolveDefaultRolloverTargetDate(unmaterialized)).toBe('2026-06-01');
    const julFromUnmaterialized = buildRetainerRolloverPreview(unmaterialized, '2026-07-01');
    expect(julFromUnmaterialized?.carryInHours).toBe('0.00');
  });

  it('renders manager rollover button and per-cycle Wave 28A billing handoff buttons without em dashes', () => {
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectRetainerPanel
          projectId={PROJECT_ID}
          slug="agency"
          canManage
          initialStatus={baseStatusFixture}
        />,
      ),
    );
    expect(html).toContain('data-testid="retainer-rollover-open-btn"');
    expect(html).toContain('Tạo kỳ mới');
    expect(html).toContain('data-testid="retainer-cycle-billing-open-btn-2026-06"');
    expect(html).toContain('data-testid="retainer-cycle-mobile-billing-open-btn-2026-06"');
    expect(html).toContain('Nghiệm thu &amp; Thu tiền');
    expect(html).not.toContain('\u2014');
  });

  it('hides rollover and Wave 28A billing buttons for non-managers', () => {
    const redacted: ProjectRetainerStatusResult = {
      ...baseStatusFixture,
      canManage: false,
      config: { ...baseStatusFixture.config, feeAmount: null, feeCurrency: null },
      cycles: [
        {
          ...baseStatusFixture.cycles[0]!,
          billableAmount: null,
          billingCurrency: null,
          billingStatus: null,
          billingDueOn: null,
        },
      ],
    };
    const html = renderToStaticMarkup(
      wrap('en', <ProjectRetainerPanel projectId={PROJECT_ID} canManage={false} initialStatus={redacted} />),
    );
    expect(html).not.toContain('data-testid="retainer-rollover-open-btn"');
    expect(html).not.toContain('data-testid="retainer-cycle-billing-open-btn-2026-06"');
    expect(html).not.toContain('data-testid="retainer-cycle-mobile-billing-open-btn-2026-06"');
  });

  it('renders subtle retainer period badge on retainer-generated milestones in ProjectMilestonesStrip', () => {
    const retainerMilestone: ProjectMilestone = {
      id: MILESTONE_ID,
      projectId: PROJECT_ID,
      name: 'Gói định kỳ 2026-Q4',
      description: null,
      targetOn: '2026-12-31',
      status: 'open',
      sortKey: 'a0',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      taskCount: 4,
      doneTaskCount: 2,
      billableAmount: '30000000.0000',
      billingCurrency: 'VND',
      billingStatus: 'none',
      billingDueOn: '2026-12-31',
      acceptanceEnvelopeId: null,
      acceptanceCertificateCode: null,
      acceptedAt: null,
      billingProposalId: null,
      financeDraftId: null,
      paymentIntentId: null,
      invoiceRef: null,
      billedAmount: null,
      billedAt: null,
      collectedAmount: null,
      collectedAt: null,
      retainerPeriodKey: '2026-Q4',
      retainerPeriodStartOn: '2026-10-01',
      retainerPeriodEndOn: '2026-12-31',
      retainerHoursCapSnapshot: '120.00',
      retainerCarryInHours: '0.00',
    };
    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectMilestonesStrip
          milestones={[retainerMilestone]}
          selectedMilestoneId=""
          onSelectMilestoneId={() => undefined}
        />,
      ),
    );
    expect(html).toContain(`data-testid="milestone-strip-retainer-period-${MILESTONE_ID}"`);
    expect(html).toContain('2026-Q4');
  });

  it('registers rollover_cycle command label and Wave 29D Slice 2 copy in both vi and en catalogs', () => {
    expect(viMessages.commands.projects.retainer.rollover_cycle).toBeTruthy();
    expect(en.commands.projects.retainer.rollover_cycle).toBeTruthy();
    expect(viMessages.projects.budget.retainerRolloverBtn).toBe('Tạo kỳ mới');
    expect(viMessages.projects.budget.retainerCycleAcceptanceBillingBtn).toBe('Nghiệm thu & Thu tiền');
    expect(en.projects.budget.retainerRolloverBtn).toBeTruthy();
    expect(en.projects.budget.retainerCycleAcceptanceBillingBtn).toBeTruthy();
    expect(viMessages.projects.softwareMeta.milestoneRetainerPeriodBadge).toBeTruthy();
    expect(en.projects.softwareMeta.milestoneRetainerPeriodBadge).toBeTruthy();
  });
});
