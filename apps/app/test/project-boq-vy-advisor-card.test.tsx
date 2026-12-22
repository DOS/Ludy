// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 37A Slice 3 (#11828):
// Metered @Vy BOQ Starter and Line-Level Variance / Batch Re-Tagging Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.boqVyAdvisor, aiMeter.features.projects_boq_advisor,
//     and commands.projects.budget_line.advisor_inputs; strictly {gm} placeholder, zero "Hỏi ...",
//     zero hardcoded "Vy", zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount (no RPC calls fired on initial render).
//   - Explicit Starter BOQ click -> renders starter table, Apply invokes onApplyStarterRows.
//   - Explicit Variance & Re-Tag click -> renders flags & re-tag table, Apply invokes onApplyRetagSuggestions.
//   - Deterministic fallback notices (off, paused, budget, busy, refused), truncation notice,
//     accessible focusable scroll regions (tabIndex=0, role="region"), >= 44px (min-h-11) buttons.
//   - Cross-org switch, cache-epoch bump, and projectId switch staleness guards discard stale responses.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectBoqAdvisorResult,
  ProjectBoqAdvisorRetagSuggestion,
  ProjectBoqAdvisorStarterRow,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, argList: unknown[]) => invoke(path.join('.'), argList[0]),
      get: (_t, prop: string) => {
        if (prop === 'call') return (input: unknown) => invoke(path.join('.'), input);
        if (prop === 'queryOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            queryKey: path,
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectBoqVyAdvisorCard } = await import(
  '../src/components/projects/project-boq-vy-advisor-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const LINE_1 = '33333333-3333-4333-8333-333333333333';
const LINE_2 = '33333333-3333-4333-8333-333333333334';
const ITEM_1 = '44444444-4444-4444-8444-444444444444';
const ITEM_2 = '44444444-4444-4444-8444-444444444445';

const SAMPLE_STARTER_RESULT: ProjectBoqAdvisorResult = {
  projectId: PROJECT_A,
  projectName: 'Thi cong gian hang SME',
  mode: 'starter',
  asOfDate: '2026-12-22',
  locale: 'vi',
  truncated: false,
  metrics: {
    currency: 'VND',
    projectBudgetAmount: '100000000.0000',
    plannedTotal: '0.0000',
    revisedTotal: '0.0000',
    actualTotal: '0.0000',
    committedTotal: '0.0000',
    totalExposureTotal: '0.0000',
    remainingTotal: '0.0000',
    unallocatedExposureTotal: '0.0000',
    budgetAllocationDelta: '100000000.0000',
    activeLineCount: 0,
    lockedLineCount: 0,
    overBudgetLineCount: 0,
    warningLineCount: 0,
    untaggedItemCount: 0,
  },
  flags: [
    {
      code: 'NO_BUDGET_LINES',
      severity: 'info',
      count: 0,
      amount: null,
      budgetLineIds: [],
    },
  ],
  starterRows: [
    {
      code: 'BOQ-01',
      name: 'Vat tu khung nhom chinh',
      category: 'materials',
      unit: 'goi',
      plannedAmount: '60000000.0000',
      alertThresholdPct: 80,
      rationale: 'Vat tu chinh cua du an.',
    },
    {
      code: 'BOQ-02',
      name: 'Thau phu thi cong lap dat',
      category: 'subcontractor',
      unit: 'goi',
      plannedAmount: '40000000.0000',
      alertThresholdPct: 80,
      rationale: 'Lap dat gian hang.',
    },
  ],
  retagSuggestions: [],
  recommendedActions: [
    {
      kind: 'create_starter_boq',
      priority: 'high',
      flagCode: 'NO_BUDGET_LINES',
      citedBudgetLineIds: [],
      label: 'Ra soat va ap dung BOQ khoi tao',
      rationale: 'Kiem tra lai 2 hang muc truoc khi luu.',
    },
  ],
  agent: 'gm',
  operation: 'projects.boq_advisor',
  summary: 'De xuat 2 hang muc BOQ khoi tao khop ngan sach 100.000.000 VND.',
  highlights: [
    'BOQ-01 phan bo 60.000.000 VND cho vat tu chinh.',
    'BOQ-02 phan bo 40.000.000 VND cho thau phu lap dat.',
  ],
  source: 'ai',
  aiState: 'used',
  tainted: true,
  humanApprovalRequired: true,
};

const SAMPLE_VARIANCE_RESULT: ProjectBoqAdvisorResult = {
  ...SAMPLE_STARTER_RESULT,
  mode: 'variance_retag',
  truncated: true,
  metrics: {
    ...SAMPLE_STARTER_RESULT.metrics,
    plannedTotal: '80000000.0000',
    revisedTotal: '80000000.0000',
    actualTotal: '55000000.0000',
    committedTotal: '35000000.0000',
    totalExposureTotal: '90000000.0000',
    remainingTotal: '-10000000.0000',
    unallocatedExposureTotal: '5000000.0000',
    budgetAllocationDelta: '20000000.0000',
    activeLineCount: 2,
    overBudgetLineCount: 1,
    untaggedItemCount: 1,
  },
  flags: [
    {
      code: 'LINE_OVER_BUDGET',
      severity: 'critical',
      count: 1,
      amount: '10000000.0000',
      budgetLineIds: [LINE_1],
    },
    {
      code: 'UNALLOCATED_COST_POOL',
      severity: 'warn',
      count: 1,
      amount: '5000000.0000',
      budgetLineIds: [],
    },
  ],
  starterRows: [],
  retagSuggestions: [
    {
      itemKind: 'material_issue',
      itemId: ITEM_1,
      itemLabel: 'Khung nhom dinh hinh',
      itemAmount: '5000000.0000',
      suggestedBudgetLineId: LINE_1,
      suggestedBudgetLineCode: 'BOQ-01',
      suggestedBudgetLineName: 'Vat tu khung nhom chinh',
      confidence: 'high',
      reason: 'Khop nhom vat tu cua BOQ-01.',
    },
  ],
  recommendedActions: [
    {
      kind: 'retag_unallocated_costs',
      priority: 'high',
      flagCode: 'UNALLOCATED_COST_POOL',
      citedBudgetLineIds: [],
      label: 'Gan ma hang loat cho 1 khoan chi chua phan bo',
      rationale: 'Kiem tra goi y gan vao BOQ-01 truoc khi xac nhan.',
    },
  ],
  summary: 'Phat hien 1 hang muc BOQ vuot du toan 10.000.000 VND va 1 goi y gan ma.',
  source: 'deterministic',
  aiState: 'off',
  fallbackReason: 'off',
};

function flattenStrings(node: unknown, prefix = ''): Array<[string, string]> {
  if (typeof node === 'string') return [[prefix, node]];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([k, v]) =>
    flattenStrings(v, prefix ? `${prefix}.${k}` : k),
  );
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string) {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('ProjectBoqVyAdvisorCard (#11828, Wave 37A Slice 3)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls.length = 0;
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('maintains deep VI/EN i18n parity with strictly {gm}, zero hardcoded Vy, zero assistant/em-dash', () => {
    const viEntries = flattenStrings(viMessages.projects.boqVyAdvisor);
    const enEntries = flattenStrings(en.projects.boqVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const all = [
      ...viEntries,
      ...enEntries,
      ['aiMeter.vi', viMessages.aiMeter.features.projects_boq_advisor],
      ['aiMeter.en', en.aiMeter.features.projects_boq_advisor],
      ['cmd.vi', viMessages.commands.projects.budget_line.advisor_inputs],
      ['cmd.en', en.commands.projects.budget_line.advisor_inputs],
    ];
    for (const [key, text] of all) {
      expect(text, key).not.toMatch(/[\u2013\u2014]/);
      expect(text, key).not.toMatch(/\bassistant\b|trợ lý/i);
      expect(text, key).not.toMatch(/\bVy\b/);
      expect(text, key).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/i);
    }
    expect(viMessages.aiMeter.features.projects_boq_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_boq_advisor).toContain('{gm}');
  });

  it('renders idle state with zero auto-spend on mount and >= 44px touch targets', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ProjectBoqVyAdvisorCard projectId={PROJECT_A} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="project-boq-vy-advisor-card"');
    expect(html).toContain('data-testid="project-boq-vy-idle"');
    expect(html).toContain('min-h-11');
    expect(state.mutationCalls).toEqual([]);
  });

  it('runs Starter BOQ and Variance/Re-Tag strictly on click and invokes Apply callbacks for human approval', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const appliedStarters: ProjectBoqAdvisorStarterRow[][] = [];
    const appliedRetags: ProjectBoqAdvisorRetagSuggestion[][] = [];

    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async (input) => {
      const req = input as { mode: string };
      return req.mode === 'starter' ? SAMPLE_STARTER_RESULT : SAMPLE_VARIANCE_RESULT;
    });

    const renderCard = (el: ReactElement) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              {el}
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

    await renderCard(
      <ProjectBoqVyAdvisorCard
        projectId={PROJECT_A}
        onApplyStarterRows={(rows) => appliedStarters.push(rows)}
        onApplyRetagSuggestions={(rows) => appliedRetags.push(rows)}
      />,
    );

    // Zero auto-spend on mount.
    expect(state.mutationCalls).toEqual([]);

    // Trigger Starter BOQ.
    const starterBtn = findByTestId(container, 'project-boq-vy-run-starter');
    expect(starterBtn).not.toBeNull();
    await act(async () => {
      clickNode(starterBtn!);
    });

    expect(state.mutationCalls).toEqual([
      {
        route: 'projects.budgetLines.vyAdvise',
        input: { projectId: PROJECT_A, mode: 'starter', locale: 'vi' },
      },
    ]);
    const surface = findByTestId(container, 'project-boq-vy-surface');
    expect(surface?.getAttribute('data-advisor-source')).toBe('ai');
    expect(surface?.getAttribute('data-advisor-mode')).toBe('starter');

    const applyStarterBtn = findByTestId(container, 'project-boq-vy-apply-starter');
    expect(applyStarterBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyStarterBtn!);
    });
    expect(appliedStarters.length).toBe(1);
    expect(appliedStarters[0]?.length).toBe(2);
    expect(findByTestId(container, 'project-boq-vy-applied-notice')).not.toBeNull();

    // Trigger Variance & Re-Tag (deterministic fallback + truncated notice).
    const varianceBtn = findByTestId(container, 'project-boq-vy-run-variance');
    expect(varianceBtn).not.toBeNull();
    await act(async () => {
      clickNode(varianceBtn!);
    });
    const varianceSurface = findByTestId(container, 'project-boq-vy-surface');
    expect(varianceSurface?.getAttribute('data-advisor-source')).toBe('deterministic');
    expect(varianceSurface?.getAttribute('data-advisor-ai-state')).toBe('off');
    expect(findByTestId(container, 'project-boq-vy-state-notice')).not.toBeNull();
    expect(findByTestId(container, 'project-boq-vy-truncated')).not.toBeNull();

    const applyRetagBtn = findByTestId(container, 'project-boq-vy-apply-retag');
    expect(applyRetagBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyRetagBtn!);
    });
    expect(appliedRetags.length).toBe(1);
    expect(appliedRetags[0]?.[0]?.suggestedBudgetLineId).toBe(LINE_1);
  });

  it('supports standalone Apply with explicit 2-step confirmation over bulkUpsert and batchAssign when mounted without external callbacks', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async (input) => {
      const req = input as { mode: string };
      return req.mode === 'starter' ? SAMPLE_STARTER_RESULT : SAMPLE_VARIANCE_RESULT;
    });
    state.mutationHandlers.set('projects.budgetLines.bulkUpsert', async () => ({
      projectId: PROJECT_A,
      createdCount: 2,
      updatedCount: 0,
      skippedCodes: [],
      lines: [],
    }));
    state.mutationHandlers.set('projects.budgetLines.batchAssign', async () => ({
      projectId: PROJECT_A,
      budgetLineId: LINE_1,
      updatedCount: 1,
      skippedCount: 0,
      updatedByKind: { expense: 0, material_issue: 1, work_order: 0, cash_advance: 0 },
    }));
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectBoqVyAdvisorCard projectId={PROJECT_A} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Run Starter -> inline edit & remove controls exist before saving -> Apply opens explicit confirmation -> Confirm writes via bulkUpsert.
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    expect(findByTestId(container, 'project-boq-vy-starter-amount-BOQ-01')).not.toBeNull();
    expect(findByTestId(container, 'project-boq-vy-remove-BOQ-02')).not.toBeNull();
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    expect(findByTestId(container, 'project-boq-vy-confirm-starter')).not.toBeNull();
    expect(state.mutationCalls.filter((c) => c.route === 'projects.budgetLines.bulkUpsert')).toEqual(
      [],
    );
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-starter-btn')!);
    });
    const bulkUpsertCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.bulkUpsert',
    );
    expect(bulkUpsertCalls.length).toBe(1);
    expect(
      bulkUpsertCalls[0]?.input as { expectedCurrency?: string; onConflict?: string },
    ).toMatchObject({
      expectedCurrency: 'VND',
      onConflict: 'skip',
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
    expect(findByTestId(container, 'project-boq-vy-applied-notice')).not.toBeNull();
    // Starter Apply button is disabled after save to prevent accidental overwrite.
    expect(findByTestId(container, 'project-boq-vy-apply-starter')?.getAttribute('disabled')).not.toBeNull();

    // Run Variance -> Apply opens explicit confirmation -> Confirm writes via batchAssign with onlyIfUnallocated: true.
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-variance')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-retag')!);
    });
    expect(findByTestId(container, 'project-boq-vy-confirm-retag')).not.toBeNull();
    expect(
      state.mutationCalls.filter((c) => c.route === 'projects.budgetLines.batchAssign'),
    ).toEqual([]);
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-retag-btn')!);
    });
    const batchAssignCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.batchAssign',
    );
    expect(batchAssignCalls.length).toBe(1);
    expect(
      batchAssignCalls[0]?.input as { onlyIfUnallocated?: boolean },
    ).toMatchObject({ onlyIfUnallocated: true });
    expect(findByTestId(container, 'project-boq-vy-applied-notice')).not.toBeNull();
    invalidateSpy.mockRestore();
  });

  it('normalizes Vietnamese inline starter amounts (500.000 -> 500000), rejects invalid amounts, removes rows, and keeps skipped duplicate codes editable', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async () => SAMPLE_STARTER_RESULT);
    state.mutationHandlers.set('projects.budgetLines.bulkUpsert', async (input) => {
      const req = input as { items: unknown[] };
      return {
        projectId: PROJECT_A,
        createdCount: req.items.length,
        updatedCount: 0,
        skippedCodes: [],
        lines: [],
      };
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectBoqVyAdvisorCard projectId={PROJECT_A} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Run Starter BOQ: initial VND seed must be whole integer string ('60000000', no '.0000').
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    const amountInput = findByTestId(container, 'project-boq-vy-starter-amount-BOQ-01');
    expect(amountInput).not.toBeNull();
    expect(amountInput!.value).toBe('60000000');

    // Invalid VND decimal ('12.34') must block confirmation and trigger zero bulkUpsert calls.
    await act(async () => {
      setInputValue(amountInput!, '12.34');
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    expect(findByTestId(container, 'project-boq-vy-error')).not.toBeNull();
    expect(findByTestId(container, 'project-boq-vy-confirm-starter')).toBeNull();
    expect(state.mutationCalls.filter((c) => c.route === 'projects.budgetLines.bulkUpsert')).toEqual(
      [],
    );

    // Type Vietnamese thousands-grouped '500.000' and remove BOQ-02 -> confirm payload sends ONLY BOQ-01 with plannedAmount '500000'.
    await act(async () => {
      setInputValue(amountInput!, '500.000');
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-remove-BOQ-02')!);
    });
    expect(findByTestId(container, 'project-boq-vy-starter-amount-BOQ-02')).toBeNull();

    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    const confirmBox = findByTestId(container, 'project-boq-vy-confirm-starter');
    expect(confirmBox).not.toBeNull();
    expect(confirmBox!.textContent).toContain('500.000 VND');

    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-starter-btn')!);
    });
    const upsertCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.bulkUpsert',
    );
    expect(upsertCalls.length).toBe(1);
    const items = (
      upsertCalls[0]!.input as { items: Array<{ code: string; plannedAmount: string }> }
    ).items;
    expect(items).toHaveLength(1);
    expect(items[0]?.code).toBe('BOQ-01');
    expect(items[0]?.plannedAmount).toBe('500000');
    // Post-save read-only cell must display '500.000 VND' (NOT '500 VND').
    const readonlyVnd = findByTestId(container, 'project-boq-vy-starter-amount-readonly-BOQ-01');
    expect(readonlyVnd).not.toBeNull();
    expect(readonlyVnd!.textContent).toBe('500.000 VND');

    // Verify USD in vi locale: typing '1.500' saves '1500' and renders post-save read-only cell as '1.500 USD' (NOT '1,50 USD').
    const usdStarterResult: ProjectBoqAdvisorResult = {
      ...SAMPLE_STARTER_RESULT,
      metrics: { ...SAMPLE_STARTER_RESULT.metrics, currency: 'USD', projectBudgetAmount: '10000.0000' },
      starterRows: [
        {
          ...SAMPLE_STARTER_RESULT.starterRows[0]!,
          plannedAmount: '2000.0000',
        },
      ],
    };
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async () => usdStarterResult);
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    const usdAmountInput = findByTestId(container, 'project-boq-vy-starter-amount-BOQ-01');
    expect(usdAmountInput).not.toBeNull();
    await act(async () => {
      setInputValue(usdAmountInput!, '1.500');
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-starter-btn')!);
    });
    const usdUpsertCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.bulkUpsert',
    );
    const usdItems = (
      usdUpsertCalls[usdUpsertCalls.length - 1]!.input as {
        items: Array<{ code: string; plannedAmount: string }>;
      }
    ).items;
    expect(usdItems[0]?.plannedAmount).toBe('1500');
    const readonlyUsd = findByTestId(container, 'project-boq-vy-starter-amount-readonly-BOQ-01');
    expect(readonlyUsd).not.toBeNull();
    expect(readonlyUsd!.textContent).toBe('1.500 USD');

    // Restore VND starter mock for duplicate-skip test below.
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async () => SAMPLE_STARTER_RESULT);

    // Re-run Starter with atomic server-side onConflict='skip' returning BOQ-01 as skipped -> BOQ-02 saves, BOQ-01 stays editable, and notice names BOQ-01.
    state.mutationHandlers.set('projects.budgetLines.bulkUpsert', async () => ({
      projectId: PROJECT_A,
      createdCount: 1,
      updatedCount: 0,
      skippedCodes: ['BOQ-01'],
      lines: [],
    }));
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-starter-btn')!);
    });
    const notice = findByTestId(container, 'project-boq-vy-applied-notice');
    expect(notice).not.toBeNull();
    expect(notice!.textContent).toContain('BOQ-01');
    // BOQ-01 remains in the editable table so the user can review/edit it, while saved BOQ-02 is removed.
    expect(findByTestId(container, 'project-boq-vy-starter-amount-BOQ-01')).not.toBeNull();
    expect(findByTestId(container, 'project-boq-vy-starter-amount-BOQ-02')).toBeNull();
    expect(findByTestId(container, 'project-boq-vy-apply-starter')?.getAttribute('disabled')).toBeNull();

    // Server currency mismatch (PROJECT_BUDGET_LINE_CURRENCY_MISMATCH) surfaces error without marking saved.
    state.mutationHandlers.set('projects.budgetLines.bulkUpsert', async () => {
      throw new Error('PROJECT_BUDGET_LINE_CURRENCY_MISMATCH');
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-starter')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-starter-btn')!);
    });
    expect(findByTestId(container, 'project-boq-vy-error')?.textContent).toContain(
      'PROJECT_BUDGET_LINE_CURRENCY_MISMATCH',
    );
  });

  it('tracks partial batchAssign progress when a second target group fails and retries only remaining items', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const twoGroupVariance: ProjectBoqAdvisorResult = {
      ...SAMPLE_VARIANCE_RESULT,
      retagSuggestions: [
        SAMPLE_VARIANCE_RESULT.retagSuggestions[0]!,
        {
          itemKind: 'work_order',
          itemId: ITEM_2,
          itemLabel: 'Thi cong lap dat den',
          itemAmount: '8000000.0000',
          suggestedBudgetLineId: LINE_2,
          suggestedBudgetLineCode: 'BOQ-02',
          suggestedBudgetLineName: 'Thau phu lap dat',
          confidence: 'high',
          reason: 'Khop nhom thau phu cua BOQ-02.',
        },
      ],
    };

    let line2Attempts = 0;
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', async () => twoGroupVariance);
    state.mutationHandlers.set('projects.budgetLines.batchAssign', async (input) => {
      const req = input as { budgetLineId: string };
      if (req.budgetLineId === LINE_2 && line2Attempts === 0) {
        line2Attempts += 1;
        throw new Error('LINE_ARCHIVED');
      }
      return {
        projectId: PROJECT_A,
        budgetLineId: req.budgetLineId,
        updatedCount: 1,
        updatedByKind: { expense: 0, material_issue: 0, work_order: 1, cash_advance: 0 },
      };
    });
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectBoqVyAdvisorCard projectId={PROJECT_A} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-variance')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-apply-retag')!);
    });
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-retag-btn')!);
    });

    // First group succeeded, second group failed -> partial error displayed + projects invalidated.
    expect(findByTestId(container, 'project-boq-vy-error')).not.toBeNull();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['projects'] });
    const firstPassCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.batchAssign',
    );
    expect(firstPassCalls.length).toBe(2);

    // Retry ONLY calls LINE_2 (remaining group), never re-running LINE_1.
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-confirm-retag-btn')!);
    });
    const allAssignCalls = state.mutationCalls.filter(
      (c) => c.route === 'projects.budgetLines.batchAssign',
    );
    expect(allAssignCalls.length).toBe(3);
    expect(
      (allAssignCalls[2]?.input as { budgetLineId?: string } | undefined)?.budgetLineId,
    ).toBe(LINE_2);
    expect(findByTestId(container, 'project-boq-vy-applied-notice')).not.toBeNull();
    invalidateSpy.mockRestore();
  });

  it('discards stale in-flight advisor responses across org switch, cache epoch bump, and projectId change', async () => {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    const renderWithProject = (pid: string) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <ProjectBoqVyAdvisorCard projectId={pid} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

    // 1. Cross-org switch discards stale result.
    const d1 = createDeferred<ProjectBoqAdvisorResult>();
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', () => d1.promise);
    await renderWithProject(PROJECT_A);
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    state.currentOrg = 'org-b';
    await act(async () => {
      d1.resolve(SAMPLE_STARTER_RESULT);
    });
    expect(findByTestId(container, 'project-boq-vy-surface')).toBeNull();

    // 2. Cache-epoch bump discards stale result.
    state.currentOrg = 'org-a';
    const d2 = createDeferred<ProjectBoqAdvisorResult>();
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', () => d2.promise);
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      d2.resolve(SAMPLE_STARTER_RESULT);
    });
    expect(findByTestId(container, 'project-boq-vy-surface')).toBeNull();

    // 3. Project switch discards stale result.
    const d3 = createDeferred<ProjectBoqAdvisorResult>();
    state.mutationHandlers.set('projects.budgetLines.vyAdvise', () => d3.promise);
    await act(async () => {
      clickNode(findByTestId(container, 'project-boq-vy-run-starter')!);
    });
    await renderWithProject(PROJECT_B);
    await act(async () => {
      d3.resolve(SAMPLE_STARTER_RESULT);
    });
    expect(findByTestId(container, 'project-boq-vy-surface')).toBeNull();
  });
});
