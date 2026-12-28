// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR/DOM tests for Wave 30-4 (Refs #13359):
// 1. Recurring expense template costObject draft helpers, validation, and badge rendering
// 2. Project target budget / min gross-margin% validation, badges (over_budget, low_margin,
//    ok, unconfigured + dual flags), and inline editor role gating
// 3. Interactive overhead allocation modal helpers (decimal.js exact 100% tie-out, manual %
//    precision, Hamilton tiny-pool fallback, note validation) and modal rendering states
// 4. Visual UX guardrails (44px touch targets, accounting-table-region, zero em dashes,
//    zero "Hỏi <coworker>" chat buttons, and 1:1 en/vi key + placeholder parity).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CostingOverheadPreviewOut,
  CostingProjectPnlBucketOut,
  CostingProjectPnlReportOut,
  RecurringExpenseTemplateView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  buildOverheadPreviewQueryInput,
  canManageCostingTargetsRole,
  canProposeOverheadRole,
  computeLiveManualAllocations,
  computeManualPctSummary,
  parseMinGrossMarginPctInput,
  parseTargetBudgetInput,
  resolveBucketTargetFlags,
  resolveBucketTargetStatus,
  seedManualTargetsFromBuckets,
  splitEqualPercentages,
  validateOverheadNote,
  verifyOverheadPreviewTieOut,
} from '../src/lib/costing-overhead.ts';
import {
  blankRecurringTemplateDraft,
  draftFromRecurringTemplate,
  validateRecurringTemplateDraft,
} from '../src/lib/finance-budgets.ts';

const ENTITY_VN = '0190a000-0000-7000-8000-0000000000e1';
const PRJ_A_ID = '0190a000-0000-7000-8000-000000000101';
const PROP_ID = '0190a000-0000-7000-8000-000000000202';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  overheadPreview: undefined as CostingOverheadPreviewOut | undefined,
  aiMeter: { aiOn: false, state: 'ok', resetAt: null, percent: 0 } as Record<string, unknown>,
  slug: 'hoa-mai-vn',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    useParams: () => ({ slug: testState.slug }),
    Link: ({
      to,
      params,
      search,
      children,
      ...rest
    }: {
      to?: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
      children?: React.ReactNode;
      [k: string]: unknown;
    }) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, v);
        }
      }
      if (search) {
        const qs = new URLSearchParams(search).toString();
        if (qs) href += `?${qs}`;
      }
      return (
        <a href={href} {...rest}>
          {children}
        </a>
      );
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { cloneElement, createContext, createElement: h, isValidElement, useContext } = await import('react');
  const DialogOpenContext = createContext(false);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      h(DialogOpenContext.Provider, { value: Boolean(open) }, children),
    DialogTrigger: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('span', null, children),
    DialogContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => {
      const open = useContext(DialogOpenContext);
      return open ? h('div', { role: 'dialog', 'data-testid': rest['data-testid'] }, children) : null;
    },
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogClose: ({ render, children }: { render?: ReactElement; children?: ReactNode }) =>
      isValidElement(render) ? cloneElement(render, {}, children) : h('button', { type: 'button' }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'financeCosting.overheadPreview') return testState.overheadPreview;
              if (joined === 'ai.meter') return testState.aiMeter;
              if (joined === 'org.get') return { slug: testState.slug, baseCurrency: 'VND', role: 'owner' };
              return null;
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: (e: unknown) => String(e),
  };
});

const { CostingProjectPnlTab, CostingProjectPnlControls } = await import(
  '../src/components/finance/costing-project-pnl-tab.tsx'
);
const { CostingOverheadModal, OverheadPreviewTable } = await import(
  '../src/components/finance/costing-overhead-modal.tsx'
);
const { RecurringExpensesPanel } = await import('../src/components/finance-budgets-panels.tsx');

function renderWithI18n(node: React.ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency="VND">{node}</OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafEntries(v as Record<string, unknown>, next));
    } else if (typeof v === 'string') {
      out.push([next, v]);
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  const matches = text.match(/\{[a-zA-Z0-9_]+\}/g) ?? [];
  return [...new Set(matches)].sort();
}

function makeProjectBucket(overrides: Partial<CostingProjectPnlBucketOut> = {}): CostingProjectPnlBucketOut {
  return {
    costObjectKind: 'project',
    costObjectCode: 'PRJ-WEB',
    costObjectId: PRJ_A_ID,
    label: 'Website Redesign',
    revenue: '100000000',
    directCost: '60000000',
    grossProfit: '40000000',
    grossMarginPct: '40.00',
    opex: '10000000',
    netProfit: '30000000',
    netMarginPct: '30.00',
    status: 'healthy',
    entryCount: 4,
    targetBudget: null,
    minGrossMarginPct: null,
    budgetVariance: null,
    budgetUsedPct: null,
    marginVariancePct: null,
    overBudget: false,
    lowMargin: false,
    targetFlags: [],
    targetStatus: 'unconfigured',
    ...overrides,
  };
}

function makeReport(projects: CostingProjectPnlBucketOut[]): CostingProjectPnlReportOut {
  return {
    periodKind: 'month',
    period: '2026-10',
    from: '2026-10-01',
    to: '2026-10-31',
    legalEntityId: ENTITY_VN,
    regime: 'tt133',
    currency: 'VND',
    projectsLookupAvailable: true,
    projects,
    otherAssigned: null,
    unassigned: {
      costObjectKind: null,
      costObjectCode: 'UNASSIGNED',
      costObjectId: null,
      label: 'Unassigned',
      revenue: '0',
      directCost: '0',
      grossProfit: '0',
      grossMarginPct: null,
      opex: '5000000',
      netProfit: '-5000000',
      netMarginPct: null,
      status: 'loss',
      entryCount: 1,
    },
    totals: {
      revenue: '100000000',
      directCost: '60000000',
      grossProfit: '40000000',
      opex: '15000000',
      netProfit: '25000000',
      netMarginPct: '25.00',
    },
    tieOut: {
      periodRevenue: '100000000',
      periodDirectCost: '60000000',
      periodOpex: '15000000',
      periodOperatingProfit: '25000000',
      reconciled: true,
      revenueDiff: '0',
      directCostDiff: '0',
      opexDiff: '0',
      netProfitDiff: '0',
      b02NetRevenue: '100000000',
      b02Cogs: '60000000',
      b02Opex: '15000000',
      wipMovement: '0',
    },
    targetAlertCounts: {
      overBudgetCount: projects.filter((p) => p.overBudget).length,
      lowMarginCount: projects.filter((p) => p.lowMargin).length,
      okCount: projects.filter((p) => p.targetStatus === 'ok').length,
      unconfiguredCount: projects.filter((p) => p.targetStatus === 'unconfigured').length,
    },
    totalAssignedCount: projects.length,
    truncated: false,
  };
}

function makeOverheadPreview(overrides: Partial<CostingOverheadPreviewOut> = {}): CostingOverheadPreviewOut {
  return {
    month: '2026-10',
    from: '2026-10-01',
    to: '2026-10-31',
    postingDate: '2026-10-31',
    legalEntityId: ENTITY_VN,
    regime: 'tt133',
    currency: 'VND',
    minorUnits: 0,
    method: 'revenue_share',
    periodLocked: false,
    lockedThrough: null,
    idempotencyTag: '[OHA:2026-10:abcdef123456]',
    digest: 'abcdef123456',
    existingProposalId: null,
    existingEntryId: null,
    sourceAccounts: [
      { accountCode: '6421', amount: '6000000' },
      { accountCode: '6422', amount: '4000000' },
    ],
    totalOverhead: '10000000',
    totalAllocated: '10000000',
    tieOutDiff: '0',
    reconciled: true,
    totalBasis: '100000000',
    allocations: [
      {
        costObjectKind: 'project',
        costObjectCode: 'PRJ-A',
        costObjectId: PRJ_A_ID,
        basisAmount: '60000000',
        weightPct: '60.00',
        totalAllocated: '6000000',
        byAccount: [
          { accountCode: '6421', amount: '3600000' },
          { accountCode: '6422', amount: '2400000' },
        ],
      },
      {
        costObjectKind: 'department',
        costObjectCode: 'DEPT-OPS',
        costObjectId: null,
        basisAmount: '40000000',
        weightPct: '40.00',
        totalAllocated: '4000000',
        byAccount: [
          { accountCode: '6421', amount: '2400000' },
          { accountCode: '6422', amount: '1600000' },
        ],
      },
    ],
    journalLines: [
      {
        account: '6421',
        debit: '0',
        credit: '6000000',
        memo: 'Overhead pool 6421',
        costObject: null,
      },
      {
        account: '6421',
        debit: '3600000',
        credit: '0',
        memo: 'Allocated 6421 to PRJ-A',
        costObject: { kind: 'project', code: 'PRJ-A', id: PRJ_A_ID },
      },
    ],
    voucherDescription: 'Phan bo chi phi chung 2026-10 [OHA:2026-10:abcdef123456]',
    lineCount: 2,
    ...overrides,
  };
}

beforeEach(() => {
  testState.qc.clear();
  testState.overheadPreview = undefined;
  testState.aiMeter = { aiOn: false, state: 'ok', resetAt: null, percent: 0 };
});

describe('Wave 30-4 Feature 1: Recurring template costObject draft & badge', () => {
  it('initializes, hydrates, and validates costObject on recurring template drafts', () => {
    const blank = blankRecurringTemplateDraft('tt133');
    expect(blank.costObjectDraft).toEqual({ kind: '', code: '', id: null });

    const template: RecurringExpenseTemplateView = {
      id: '0190a000-0000-7000-8000-000000000301',
      legalEntityId: ENTITY_VN,
      label: 'Office rent',
      category: 'rent',
      voucherType: 'bank_debit',
      amount: '15000000',
      partyId: null,
      partyName: null,
      expenseAccount: '6422',
      cashAccount: '1121',
      dayOfMonth: 5,
      active: true,
      costObject: { kind: 'department', code: 'DEPT-HQ' },
      generationStatus: 'not_generated',
      proposalId: null,
      voucherDate: '2026-10-05',
    };

    const hydrated = draftFromRecurringTemplate(template);
    expect(hydrated.costObjectDraft).toEqual({ kind: 'department', code: 'DEPT-HQ', id: null });
    expect(validateRecurringTemplateDraft(hydrated, 'tt133')).toEqual({});

    // Missing code when kind is selected fails validation
    expect(
      validateRecurringTemplateDraft(
        { ...hydrated, costObjectDraft: { kind: 'project', code: '   ', id: null } },
        'tt133',
      ),
    ).toHaveProperty('costObject', true);

    // Reserved code fails validation
    expect(
      validateRecurringTemplateDraft(
        { ...hydrated, costObjectDraft: { kind: 'project', code: 'UNASSIGNED', id: null } },
        'tt133',
      ),
    ).toHaveProperty('costObject', true);

    // Renders costObject badge inline in recurring template table
    const html = renderWithI18n(
      <RecurringExpensesPanel
        slug="hoa-mai-vn"
        month="2026-10"
        templates={[template]}
        canManage
        canGenerate
        isGenerating={false}
        lastResult={null}
        generateError={null}
        onAddTemplate={() => undefined}
        onEditTemplate={() => undefined}
        onToggleActive={() => undefined}
        onRemoveTemplate={() => undefined}
        onGenerateDrafts={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain(`recurring-cost-object-badge-${template.id}`);
    expect(html).toContain('DEPT-HQ');
  });
});

describe('Wave 30-4 Feature 2: Project target validation, badges & role gating', () => {
  it('validates target budget and min gross margin % accurately using decimal.js', () => {
    expect(parseTargetBudgetInput('')).toEqual({ ok: true, value: null });
    expect(parseTargetBudgetInput('15000000.5')).toEqual({ ok: true, value: '15000000.5' });
    expect(parseTargetBudgetInput('15000000.5', 'VND')).toEqual({ ok: false, error: 'budget_scale' });
    expect(parseTargetBudgetInput('15000000.00', 'VND')).toEqual({ ok: true, value: '15000000' });
    expect(parseTargetBudgetInput('15000000.5', 'USD')).toEqual({ ok: true, value: '15000000.5' });
    expect(parseTargetBudgetInput('0')).toEqual({ ok: true, value: '0' });
    expect(parseTargetBudgetInput('-5')).toEqual({ ok: false, error: 'budget_invalid' });
    expect(parseTargetBudgetInput('12.345')).toEqual({ ok: false, error: 'budget_invalid' });
    expect(parseTargetBudgetInput('1000000000000001')).toEqual({ ok: false, error: 'budget_max' });

    expect(parseMinGrossMarginPctInput('')).toEqual({ ok: true, value: null });
    expect(parseMinGrossMarginPctInput('25.5')).toEqual({ ok: true, value: '25.5' });
    expect(parseMinGrossMarginPctInput('-100')).toEqual({ ok: true, value: '-100' });
    expect(parseMinGrossMarginPctInput('100')).toEqual({ ok: true, value: '100' });
    expect(parseMinGrossMarginPctInput('100.01')).toEqual({ ok: false, error: 'margin_range' });
    expect(parseMinGrossMarginPctInput('-100.01')).toEqual({ ok: false, error: 'margin_range' });
    expect(parseMinGrossMarginPctInput('12.345')).toEqual({ ok: false, error: 'margin_invalid' });

    expect(canManageCostingTargetsRole('owner')).toBe(true);
    expect(canManageCostingTargetsRole('admin')).toBe(true);
    expect(canManageCostingTargetsRole('member')).toBe(false);
    expect(canManageCostingTargetsRole('viewer')).toBe(false);
  });

  it('renders over_budget, low_margin, ok, unconfigured, and dual flags with text labels', () => {
    const dual = makeProjectBucket({
      costObjectCode: 'PRJ-DUAL',
      targetBudget: '50000000',
      minGrossMarginPct: '45.00',
      budgetUsedPct: '140.00',
      overBudget: true,
      lowMargin: true,
      targetFlags: ['over_budget', 'low_margin'],
      targetStatus: 'over_budget',
    });
    const okRow = makeProjectBucket({
      costObjectCode: 'PRJ-OK',
      targetBudget: '90000000',
      budgetUsedPct: '77.78',
      overBudget: false,
      lowMargin: false,
      targetFlags: [],
      targetStatus: 'ok',
    });
    const unconfiguredRow = makeProjectBucket({
      costObjectCode: 'PRJ-NONE',
      targetStatus: 'unconfigured',
      targetFlags: [],
    });

    expect(resolveBucketTargetStatus(dual)).toBe('over_budget');
    expect(resolveBucketTargetFlags(dual)).toEqual(['over_budget', 'low_margin']);
    expect(resolveBucketTargetStatus(okRow)).toBe('ok');
    expect(resolveBucketTargetStatus(unconfiguredRow)).toBe('unconfigured');

    const report = makeReport([dual, okRow, unconfiguredRow]);
    const managerHtml = renderWithI18n(
      <CostingProjectPnlTab
        slug="hoa-mai-vn"
        report={report}
        filteredRows={report.projects}
        loading={false}
        isError={false}
        locale="vi"
        effectiveCurrency="VND"
        hasActiveFilters={false}
        canManageTargets
        onResetFilters={() => undefined}
      />,
      'vi',
    );
    expect(managerHtml).toContain('costing-projects-target-summary');
    expect(managerHtml).toContain('costing-project-target-badge-PRJ-DUAL-over_budget');
    expect(managerHtml).toContain('costing-project-target-badge-PRJ-DUAL-low_margin');
    expect(managerHtml).toContain('Vượt ngân sách');
    expect(managerHtml).toContain('Biên gộp thấp');
    expect(managerHtml).toContain('Đạt mục tiêu');
    expect(managerHtml).toContain('Chưa đặt mục tiêu');
    expect(managerHtml).toContain('costing-project-target-edit-PRJ-DUAL');

    const viewerHtml = renderWithI18n(
      <CostingProjectPnlTab
        slug="hoa-mai-vn"
        report={report}
        filteredRows={report.projects}
        loading={false}
        isError={false}
        locale="vi"
        effectiveCurrency="VND"
        hasActiveFilters={false}
        canManageTargets={false}
        onResetFilters={() => undefined}
      />,
      'vi',
    );
    expect(viewerHtml).not.toContain('costing-project-target-edit-PRJ-DUAL');

    const controlsHtml = renderWithI18n(
      <CostingProjectPnlControls
        periodKind="month"
        onPeriodKindChange={() => undefined}
        quarter="2026-Q4"
        quarterOptions={['2026-Q4']}
        onQuarterChange={() => undefined}
        kindFilter="all"
        onKindFilterChange={() => undefined}
        onOpenOverhead={() => undefined}
      />,
      'vi',
    );
    expect(controlsHtml).toContain('costing-overhead-open');
    expect(controlsHtml).toContain('Phân bổ chi phí chung');
  });
});

describe('Wave 30-4 Feature 3: Overhead allocation decimal.js math & modal states', () => {
  it('computes exact 100% splits, validates manual %, and preserves precision on 99.9999%', () => {
    expect(canProposeOverheadRole('owner')).toBe(true);
    expect(canProposeOverheadRole('admin')).toBe(true);
    expect(canProposeOverheadRole('member')).toBe(true);
    expect(canProposeOverheadRole('viewer')).toBe(false);

    expect(splitEqualPercentages(3)).toEqual(['33.33', '33.33', '33.34']);
    expect(splitEqualPercentages(1)).toEqual(['100.00']);
    expect(splitEqualPercentages(0)).toEqual([]);

    const seeded = seedManualTargetsFromBuckets([
      makeProjectBucket({ costObjectCode: 'PRJ-1' }),
      makeProjectBucket({ costObjectCode: 'PRJ-2' }),
      makeProjectBucket({ costObjectCode: 'UNASSIGNED', costObjectKind: null }),
    ]);
    expect(seeded).toHaveLength(2);
    expect(computeManualPctSummary(seeded).isExact100).toBe(true);

    // 33.3333 * 3 = 99.9999% must NOT round display to 100.00% or pass isExact100
    const nearHundred = computeManualPctSummary([
      { key: 'a', kind: 'project', code: 'PRJ-1', id: null, manualPct: '33.3333' },
      { key: 'b', kind: 'project', code: 'PRJ-2', id: null, manualPct: '33.3333' },
      { key: 'c', kind: 'project', code: 'PRJ-3', id: null, manualPct: '33.3333' },
    ]);
    expect(nearHundred.isExact100).toBe(false);
    expect(nearHundred.sumPct).toBe('99.9999');

    // Duplicate & reserved detection
    const bad = computeManualPctSummary([
      { key: 'a', kind: 'project', code: 'PRJ-1', id: null, manualPct: '50' },
      { key: 'b', kind: 'project', code: 'prj-1', id: null, manualPct: '25' },
      { key: 'c', kind: 'project', code: 'OTHER_ASSIGNED', id: null, manualPct: '25' },
    ]);
    expect(bad.errors.b).toBe('duplicate_target');
    expect(bad.errors.c).toBe('reserved_code');
    expect(bad.hasErrors).toBe(true);

    // Exact decimal.js live allocations tie 100% to pool on VND (0 decimals) and USD (2 decimals)
    const liveVnd = computeLiveManualAllocations('1000000', 'VND', [
      { key: 'a', kind: 'project', code: 'PRJ-1', id: null, manualPct: '33.33' },
      { key: 'b', kind: 'project', code: 'PRJ-2', id: null, manualPct: '33.33' },
      { key: 'c', kind: 'project', code: 'PRJ-3', id: null, manualPct: '33.34' },
    ]);
    expect(liveVnd?.reconciled).toBe(true);
    expect(liveVnd?.totalAllocated).toBe('1000000');
    expect(liveVnd?.diff).toBe('0');

    // Tiny pool safeguard (Hamilton fallback keeps all lines non-negative, exact, and last-index wins on tie)
    const tiny = computeLiveManualAllocations('1', 'VND', [
      { key: 'a', kind: 'project', code: 'PRJ-1', id: null, manualPct: '33.33' },
      { key: 'b', kind: 'project', code: 'PRJ-2', id: null, manualPct: '33.33' },
      { key: 'c', kind: 'project', code: 'PRJ-3', id: null, manualPct: '33.34' },
    ]);
    expect(tiny?.reconciled).toBe(true);
    expect(tiny?.totalAllocated).toBe('1');
    expect(tiny?.rows.every((r) => !r.totalAllocated.startsWith('-'))).toBe(true);

    // 5 equal 20% targets on 3 VND makes standard plug negative (3 - 4 = -1), triggering
    // Hamilton fallback where largest remainder + last-index tie-break assigns ['0','0','1','1','1'].
    const tiePool = computeLiveManualAllocations('3', 'VND', [
      { key: 'a', kind: 'project', code: 'PRJ-1', id: null, manualPct: '20' },
      { key: 'b', kind: 'project', code: 'PRJ-2', id: null, manualPct: '20' },
      { key: 'c', kind: 'project', code: 'PRJ-3', id: null, manualPct: '20' },
      { key: 'd', kind: 'project', code: 'PRJ-4', id: null, manualPct: '20' },
      { key: 'e', kind: 'project', code: 'PRJ-5', id: null, manualPct: '20' },
    ]);
    expect(tiePool?.reconciled).toBe(true);
    expect(tiePool?.totalAllocated).toBe('3');
    expect(tiePool?.rows.map((r) => r.totalAllocated)).toEqual(['0', '0', '1', '1', '1']);

    // Multi-account rounding parity with server: two 0.01 USD accounts split 50/50
    // allocate and round per account (0.01/0.00 each -> 0.02/0.00 total, not 0.01/0.01).
    const multiPoolUsd = computeLiveManualAllocations(
      '0.02',
      'USD',
      [
        { key: 'a', kind: 'project', code: 'PRJ-A', id: null, manualPct: '50' },
        { key: 'b', kind: 'project', code: 'PRJ-B', id: null, manualPct: '50' },
      ],
      [
        { accountCode: '6100', amount: '0.01' },
        { accountCode: '6200', amount: '0.01' },
      ],
    );
    expect(multiPoolUsd?.reconciled).toBe(true);
    expect(multiPoolUsd?.totalAllocated).toBe('0.02');
    expect(multiPoolUsd?.rows.map((r) => r.totalAllocated)).toEqual(['0.02', '0']);

    // Note validation blocks reserved square brackets
    expect(validateOverheadNote('Q4 shared office')).toBe('ok');
    expect(validateOverheadNote('Do not use [OHA:2026-10]')).toBe('reserved_brackets');
    expect(validateOverheadNote('x'.repeat(121))).toBe('too_long');

    const input = buildOverheadPreviewQueryInput({
      month: '2026-10',
      method: 'manual_pct',
      legalEntityId: ENTITY_VN,
      note: 'Q4 split',
      manualTargets: [{ key: 'a', kind: 'project', code: 'prj-1', id: PRJ_A_ID, manualPct: '100' }],
    });
    expect(input).toEqual({
      month: '2026-10',
      method: 'manual_pct',
      legalEntityId: ENTITY_VN,
      note: 'Q4 split',
      targets: [{ kind: 'project', code: 'PRJ-1', id: PRJ_A_ID, manualPct: '100' }],
    });

    const tie = verifyOverheadPreviewTieOut(makeOverheadPreview());
    expect(tie).toEqual({
      sumAllocations: '10000000',
      sumPool: '10000000',
      tieOutDiff: '0',
      reconciled: true,
    });
  });

  it('renders modal states cleanly with AI off, period lock, existing proposal link, and viewer mode', () => {
    const preview = makeOverheadPreview({ existingProposalId: PROP_ID, periodLocked: true, lockedThrough: '2026-10-31' });
    testState.overheadPreview = preview;
    testState.qc.setQueryData(
      ['financeCosting', 'overheadPreview', { month: '2026-10', method: 'revenue_share', legalEntityId: ENTITY_VN }],
      preview,
    );
    const html = renderWithI18n(
      <CostingOverheadModal
        open
        onOpenChange={() => undefined}
        slug="hoa-mai-vn"
        legalEntityId={ENTITY_VN}
        initialMonth="2026-10"
        monthOptions={['2026-10', '2026-09']}
        currency="VND"
        canPropose={false}
        seedBuckets={[makeProjectBucket()]}
      />,
      'vi',
    );
    expect(html).toContain('costing-overhead-modal');
    expect(html).toContain('overhead-method-revenue_share');
    expect(html).toContain('overhead-method-direct_cost_share');
    expect(html).toContain('overhead-method-manual_pct');
    expect(html).toContain('overhead-locked-warning');
    expect(html).toContain(`/${testState.slug}/inbox/${PROP_ID}`);
    expect(html).toContain('overhead-viewer-hint');
    expect(html).not.toContain('overhead-propose-submit');
  });

  it('renders manual_pct server preview basis and totalBasis as percentages, never currency amounts', () => {
    const manualPreview = makeOverheadPreview({
      method: 'manual_pct',
      totalBasis: '100',
      allocations: [
        {
          costObjectKind: 'project',
          costObjectCode: 'PRJ-A',
          costObjectId: PRJ_A_ID,
          basisAmount: '60',
          weightPct: '60.00',
          totalAllocated: '6000000',
          byAccount: [
            { accountCode: '6421', amount: '3600000' },
            { accountCode: '6422', amount: '2400000' },
          ],
        },
        {
          costObjectKind: 'department',
          costObjectCode: 'DEPT-OPS',
          costObjectId: null,
          basisAmount: '40',
          weightPct: '40.00',
          totalAllocated: '4000000',
          byAccount: [
            { accountCode: '6421', amount: '2400000' },
            { accountCode: '6422', amount: '1600000' },
          ],
        },
      ],
    });
    const tie = verifyOverheadPreviewTieOut(manualPreview);
    const html = renderWithI18n(
      <OverheadPreviewTable
        preview={manualPreview}
        tieOut={tie}
        locale="vi"
        currency="VND"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="overhead-alloc-basis-PRJ-A">60%</span>');
    expect(html).toContain('data-testid="overhead-alloc-basis-DEPT-OPS">40%</span>');
    expect(html).toContain('data-testid="overhead-preview-total-basis">100%</td>');
    expect(html).not.toContain('60 ₫');
    expect(html).not.toContain('40 ₫');
    expect(html).not.toContain('100 ₫');

    const modalSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/finance/costing-overhead-modal.tsx'),
      'utf8',
    );
    expect(modalSrc).toContain('proposeSeqRef');
    expect(modalSrc).toContain('disabled={isProposing}');
  });
});

describe('Wave 30-4 UI, i18n parity & coworker identity guardrails (#13359)', () => {
  it('enforces 1:1 en/vi keys and placeholder parity, zero em dashes, 44px targets, and Vy-only rule', () => {
    const sections = [
      [en.financeCosting.projects.targets, viMessages.financeCosting.projects.targets],
      [en.financeCosting.projects.overhead, viMessages.financeCosting.projects.overhead],
    ] as const;

    for (const [enObj, viObj] of sections) {
      const enKeys = collectKeyPaths(enObj as unknown as Record<string, unknown>);
      const viKeys = collectKeyPaths(viObj as unknown as Record<string, unknown>);
      expect(viKeys).toEqual(enKeys);

      const enEntries = new Map(collectLeafEntries(enObj as unknown as Record<string, unknown>));
      const viEntries = new Map(collectLeafEntries(viObj as unknown as Record<string, unknown>));
      for (const [key, enVal] of enEntries.entries()) {
        const viVal = viEntries.get(key) ?? '';
        expect(enVal.trim().length).toBeGreaterThan(0);
        expect(viVal.trim().length).toBeGreaterThan(0);
        expect(enVal).not.toContain('\u2014');
        expect(viVal).not.toContain('\u2014');
        expect(placeholdersOf(viVal)).toEqual(placeholdersOf(enVal));
        expect(viVal).not.toMatch(/Hỏi Ly|Hỏi Uy|Hỏi Dy|Hỏi My|Hỏi Ty/i);
        expect(enVal).not.toMatch(/Ask Ly|Ask Uy|Ask Dy|Ask My|Ask Ty/i);
      }
    }

    expect(en.financeBudgets.recurring.sheet.costObjectLabel).toBeTruthy();
    expect(viMessages.financeBudgets.recurring.sheet.costObjectLabel).toBeTruthy();

    const files = [
      '../src/components/finance/costing-overhead-modal.tsx',
      '../src/components/finance/costing-project-pnl-tab.tsx',
      '../src/lib/costing-overhead.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(import.meta.dirname, rel), 'utf8');
      expect(src).not.toContain('\u2014');
      expect(src).not.toMatch(/Hỏi Ly|Ask Ly|coworker-chat/i);
    }

    const modalSrc = readFileSync(
      resolve(import.meta.dirname, '../src/components/finance/costing-overhead-modal.tsx'),
      'utf8',
    );
    expect(modalSrc).toContain('min-h-11');
    expect(modalSrc).toContain('accounting-table-region');
    expect(modalSrc).toContain('/$slug/inbox/$id');
  });
});
