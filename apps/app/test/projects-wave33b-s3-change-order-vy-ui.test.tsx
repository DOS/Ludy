// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 33B Slice 3 (#10549):
// Metered @Vy Scope Creep Detector & Change-Order Drafter UI card & i18n/brand gates.
// Covers:
//   - Deep VI/EN i18n parity for projects.changeOrderVy, aiMeter.features.projects_change_order_draft,
//     and commands.projects.change_order.draft_source; strictly {gm} placeholder, zero literal Vy,
//     zero "Hỏi ...", zero "assistant"/"trợ lý", zero em/en dashes.
//   - Zero auto-spend on mount: initial render fires 0 RPC mutations until manager clicks trigger.
//   - On-demand AI-on (ProposalSurface proposed + CoworkerAttribution coworker="gm"), null-rate unpriced
//     notice, empty-signals state, fallback notices (off, paused, budget, busy, refused), editable draft
//     inputs, explicit save calling S1 projects.changeOrders.create ONLY (never sendToPortal/apply).
//   - Cross-org switch, cache-epoch bump, and projectId switch staleness guards discard stale responses.
//   - Manager-only default mounting inside ProjectChangeOrdersPanel (hidden for non-managers/archived).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectChangeOrderMutateResult,
  ProjectChangeOrderVyDraftResult,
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
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return (input: unknown) => invoke(path.join('.'), input);
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () =>
              Promise.resolve(state.client.getQueryData([...path, opts?.input ?? null]) ?? null),
            enabled: false,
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

const { ProjectChangeOrderVyCard } = await import(
  '../src/components/projects/project-change-order-vy-card.tsx'
);
const { ProjectChangeOrdersPanel } = await import(
  '../src/components/projects/project-change-orders-panel.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const TASK_1 = '33333333-3333-4333-8333-333333333333';
const MILESTONE_1 = '44444444-4444-4444-8444-444444444444';
const FEEDBACK_1 = '55555555-5555-4555-8555-555555555555';
const CO_CREATED_ID = '66666666-6666-4666-8666-666666666666';

const SAMPLE_RESULT: ProjectChangeOrderVyDraftResult = {
  projectId: PROJECT_A,
  projectName: 'Triển khai cổng khách hàng SME',
  asOfDate: '2026-12-15',
  locale: 'vi',
  currency: 'VND',
  metrics: {
    currency: 'VND',
    budgetAmount: '50000000.00',
    budgetHours: '40.00',
    spentAmount: '25000000.00',
    marginPercent: '50.00',
    loggedBillableMinutes: 2580,
    loggedTotalMinutes: 2580,
    overrunTaskCount: 1,
    unestimatedTaskCount: 1,
    taskOverrunMinutes: 180,
    unestimatedLoggedMinutes: 60,
    projectHoursOverrunMinutes: 180,
    overdueMilestoneCount: 1,
    maxMilestoneSlipDays: 5,
    openChangesRequestedCount: 1,
    existingChangeOrderCount: 0,
    groundedHourlyRate: '500000.00',
    groundedOverrunMinutes: 240,
    groundedSuggestedHoursDeltaMinutes: 240,
    groundedSuggestedScheduleDeltaDays: 5,
    groundedSuggestedAmountDelta: '2000000.00',
    groundedMaxAmountDelta: '2000000.00',
  },
  signals: [
    {
      code: 'HOURS_OVERRUN',
      severity: 'critical',
      count: 1,
      overrunMinutes: 180,
      maxSlipDays: null,
    },
    {
      code: 'UNESTIMATED_SCOPE_TASKS',
      severity: 'info',
      count: 1,
      overrunMinutes: 60,
      maxSlipDays: null,
    },
    {
      code: 'MILESTONE_SLIP',
      severity: 'warn',
      count: 1,
      overrunMinutes: null,
      maxSlipDays: 5,
    },
    {
      code: 'PORTAL_CHANGE_REQUESTS',
      severity: 'info',
      count: 1,
      overrunMinutes: null,
      maxSlipDays: null,
    },
  ],
  overrunTasks: [
    {
      taskId: TASK_1,
      title: 'Thiết kế luồng duyệt báo giá',
      status: 'in_progress',
      estimatedMinutes: 120,
      loggedMinutes: 300,
      overrunMinutes: 180,
      unestimated: false,
      tainted: true,
    },
  ],
  overdueMilestones: [
    {
      milestoneId: MILESTONE_1,
      name: 'Bàn giao giao diện chính',
      targetOn: '2026-12-10',
      slipDays: 5,
      billableAmount: '15000000.00',
      tainted: true,
    },
  ],
  portalFeedback: [
    {
      feedbackId: FEEDBACK_1,
      taskTitle: 'Thiết kế luồng duyệt báo giá',
      snippet: 'Khách hàng đề nghị bổ sung bước kiểm tra điều khoản trước khi xác nhận.',
      createdAt: '2026-12-14T08:00:00.000Z',
      tainted: true,
    },
  ],
  existingChangeOrders: [],
  summary:
    'Dự án Triển khai cổng khách hàng SME ghi nhận 1 công việc vượt 3 giờ, 1 công việc ngoài dự toán, 1 mốc trễ 5 ngày và 1 yêu cầu chỉnh sửa đang mở.',
  draft: {
    title: 'Phụ lục điều chỉnh phạm vi luồng duyệt báo giá',
    description:
      'Bổ sung 4 giờ triển khai trị giá 2.000.000 VND theo đơn giá 500.000 VND/giờ và điều chỉnh tiến độ thêm 5 ngày.',
    suggestedAmountDelta: '2000000.00',
    suggestedHoursDeltaMinutes: 240,
    suggestedScheduleDeltaDays: 5,
    rationale: 'Đề xuất tổng hợp từ 4 tín hiệu thực tế để quản lý rà soát trước khi lưu nháp.',
    citedTaskIds: [TASK_1],
    citedMilestoneIds: [MILESTONE_1],
    citedFeedbackIds: [FEEDBACK_1],
  },
  source: 'ai',
  aiState: 'used',
  tainted: true,
  humanApprovalRequired: true,
};

function wrap(node: ReactElement, locale: 'vi' | 'en' = 'vi'): ReactElement {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (typeof obj !== 'object' || obj === null) return [prefix];
  return Object.entries(obj as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeys(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function collectStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (typeof obj !== 'object' || obj === null) return [];
  return Object.values(obj as Record<string, unknown>).flatMap((v) => collectStrings(v));
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

describe('Wave 33B Slice 3: @Vy Scope Creep Detector & Change-Order Drafter UI (#10549)', () => {
  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
  });

  it('enforces deep VI/EN i18n parity, {gm} placeholder, and zero literal coworker names, assistant terms, or em/en dashes', () => {
    expect(collectKeys(viMessages.projects.changeOrderVy)).toEqual(
      collectKeys(en.projects.changeOrderVy),
    );
    expect(viMessages.aiMeter.features.projects_change_order_draft).toContain('{gm}');
    expect(en.aiMeter.features.projects_change_order_draft).toContain('{gm}');
    expect(viMessages.commands.projects.change_order.draft_source.length).toBeGreaterThan(0);
    expect(en.commands.projects.change_order.draft_source.length).toBeGreaterThan(0);
    // commands.projects.change_order.draft_source stays {gm}-free to avoid brand regex coupling
    expect(viMessages.commands.projects.change_order.draft_source).not.toContain('{gm}');
    expect(en.commands.projects.change_order.draft_source).not.toContain('{gm}');

    const allStrings = [
      ...collectStrings(viMessages.projects.changeOrderVy),
      ...collectStrings(en.projects.changeOrderVy),
      viMessages.aiMeter.features.projects_change_order_draft,
      en.aiMeter.features.projects_change_order_draft,
      viMessages.commands.projects.change_order.draft_source,
      en.commands.projects.change_order.draft_source,
    ];
    for (const s of allStrings) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(s).not.toMatch(/Hỏi\s+\{gm\}|Ask\s+\{gm\}/i);
      expect(s).not.toMatch(/\bassistant\b|trợ\s*lý/i);
    }
    for (const s of collectStrings(en.projects.changeOrderVy)) {
      expect(s).not.toMatch(/\bMy\b/);
    }
  });

  it('fires zero mutations on mount and renders manager-only default slot inside ProjectChangeOrdersPanel', () => {
    const managerHtml = renderToStaticMarkup(
      wrap(
        <ProjectChangeOrdersPanel
          slug="org-a"
          projectId={PROJECT_A}
          canManage={true}
          canViewMoney={true}
          projectCurrency="VND"
        />,
      ),
    );
    expect(managerHtml).toContain('data-testid="project-change-orders-vy-slot"');
    expect(managerHtml).toContain('data-testid="project-change-order-vy-card"');
    expect(managerHtml).toContain('data-testid="project-change-order-vy-run"');
    expect(state.mutationCalls.length).toBe(0);

    const memberHtml = renderToStaticMarkup(
      wrap(
        <ProjectChangeOrdersPanel
          slug="org-a"
          projectId={PROJECT_A}
          canManage={false}
          canViewMoney={false}
          projectCurrency="VND"
        />,
      ),
    );
    expect(memberHtml).not.toContain('data-testid="project-change-orders-vy-slot"');
    expect(memberHtml).not.toContain('data-testid="project-change-order-vy-card"');
  });

  it('renders ProposalSurface, CoworkerAttribution, signals, grounded rate, unpriced null-rate hint, and fallback notices', () => {
    const aiHtml = renderToStaticMarkup(
      wrap(<ProjectChangeOrderVyCard projectId={PROJECT_A} initialResult={SAMPLE_RESULT} />),
    );
    expect(aiHtml).toContain('data-testid="project-change-order-vy-surface"');
    expect(aiHtml).toContain('border-dashed');
    expect(aiHtml).toContain('data-testid="project-change-order-vy-signal-HOURS_OVERRUN"');
    expect(aiHtml).toContain('data-testid="project-change-order-vy-signal-MILESTONE_SLIP"');
    expect(aiHtml).toContain('data-testid="project-change-order-vy-rate-grounded"');
    expect(aiHtml).toContain('500.000 VND');
    expect(aiHtml).toContain('data-testid="project-change-order-vy-save-btn"');
    expect(aiHtml).toContain('min-h-11');

    const unpricedResult: ProjectChangeOrderVyDraftResult = {
      ...SAMPLE_RESULT,
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
      metrics: {
        ...SAMPLE_RESULT.metrics,
        groundedHourlyRate: null,
        groundedSuggestedAmountDelta: null,
        groundedMaxAmountDelta: null,
      },
      draft: {
        ...SAMPLE_RESULT.draft!,
        suggestedAmountDelta: null,
      },
    };
    const unpricedHtml = renderToStaticMarkup(
      wrap(<ProjectChangeOrderVyCard projectId={PROJECT_A} initialResult={unpricedResult} />),
    );
    expect(unpricedHtml).toContain('data-testid="project-change-order-vy-ai-notice"');
    expect(unpricedHtml).toContain('data-testid="project-change-order-vy-rate-unpriced"');

    const emptyResult: ProjectChangeOrderVyDraftResult = {
      ...SAMPLE_RESULT,
      source: 'deterministic',
      aiState: 'empty',
      fallbackReason: 'empty',
      signals: [],
      draft: null,
    };
    const emptyHtml = renderToStaticMarkup(
      wrap(<ProjectChangeOrderVyCard projectId={PROJECT_A} initialResult={emptyResult} />),
    );
    expect(emptyHtml).toContain('data-testid="project-change-order-vy-ai-notice"');
    expect(emptyHtml).not.toContain('data-testid="project-change-order-vy-save-btn"');
  });

  it('triggers vyDraft on click, saves ONLY as draft via projects.changeOrders.create, and never auto-sends or auto-applies', async () => {
    const onDraftSaved = vi.fn();
    state.mutationHandlers.set('projects.changeOrders.vyDraft', async () => SAMPLE_RESULT);
    state.mutationHandlers.set(
      'projects.changeOrders.create',
      async () =>
        ({
          changeOrder: {
            id: CO_CREATED_ID,
            projectId: PROJECT_A,
            seqNo: 1,
            code: 'CO-001',
            title: SAMPLE_RESULT.draft!.title,
            description: SAMPLE_RESULT.draft!.description,
            amountDelta: '2000000.00',
            currency: 'VND',
            hoursDeltaMinutes: 240,
            scheduleDeltaDays: 5,
            status: 'draft',
            portalLinkId: null,
            approvedVia: null,
            esignEnvelopeId: null,
            decisionNote: null,
            decidedByName: null,
            decidedByUserId: null,
            decidedAt: null,
            appliedMilestoneId: null,
            appliedBy: null,
            appliedAt: null,
            tainted: true,
            createdBy: null,
            createdAt: '2026-12-15T10:00:00.000Z',
            updatedAt: '2026-12-15T10:00:00.000Z',
          },
        }) satisfies ProjectChangeOrderMutateResult,
    );

    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(wrap(<ProjectChangeOrderVyCard projectId={PROJECT_A} onDraftSaved={onDraftSaved} />));
      });
      expect(state.mutationCalls.length).toBe(0);

      const runBtn = container.querySelector('[data-testid="project-change-order-vy-run"]');
      expect(runBtn).not.toBeNull();
      await act(async () => {
        clickNode(runBtn!);
        await Promise.resolve();
      });
      expect(state.mutationCalls.map((c) => c.route)).toEqual(['projects.changeOrders.vyDraft']);

      const saveBtn = container.querySelector('[data-testid="project-change-order-vy-save-btn"]');
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        clickNode(saveBtn!);
        await Promise.resolve();
      });

      expect(state.mutationCalls.map((c) => c.route)).toEqual([
        'projects.changeOrders.vyDraft',
        'projects.changeOrders.create',
      ]);
      const createPayload = state.mutationCalls[1]?.input as Record<string, unknown>;
      expect(createPayload.projectId).toBe(PROJECT_A);
      expect(createPayload.title).toBe(SAMPLE_RESULT.draft!.title);
      expect(createPayload.amountDelta).toBe('2000000.00');
      expect(createPayload.hoursDeltaMinutes).toBe(240);
      expect(createPayload.scheduleDeltaDays).toBe(5);
      expect(typeof createPayload.idempotencyKey).toBe('string');
      expect(onDraftSaved).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="project-change-order-vy-saved-banner"]')).not.toBeNull();

      // #10590: Save button stays disabled while savedCode is set and draft is unmodified,
      // preventing accidental duplicate saves of the identical draft.
      const saveBtnAfter = container.querySelector('[data-testid="project-change-order-vy-save-btn"]');
      expect(saveBtnAfter?.getAttribute('disabled')).not.toBeNull();
      await act(async () => {
        clickNode(saveBtnAfter!);
        await Promise.resolve();
      });
      expect(state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create')).toHaveLength(1);

      // Editing a draft field clears savedCode, re-enables save, and sends a fresh idempotencyKey.
      const titleInput = container.querySelector('[data-testid="project-change-order-vy-input-title"]');
      expect(titleInput).not.toBeNull();
      await act(async () => {
        setInputValue(titleInput!, 'Phụ lục bổ sung đợt 2 đã chỉnh sửa');
      });
      expect(container.querySelector('[data-testid="project-change-order-vy-saved-banner"]')).toBeNull();
      const saveBtnReenabled = container.querySelector('[data-testid="project-change-order-vy-save-btn"]');
      expect(saveBtnReenabled?.getAttribute('disabled')).toBeNull();

      await act(async () => {
        clickNode(saveBtnReenabled!);
        await Promise.resolve();
      });
      const createCalls = state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create');
      expect(createCalls).toHaveLength(2);
      const secondPayload = createCalls[1]?.input as Record<string, unknown>;
      expect(secondPayload.title).toBe('Phụ lục bổ sung đợt 2 đã chỉnh sửa');
      expect(typeof secondPayload.idempotencyKey).toBe('string');
      expect(secondPayload.idempotencyKey).not.toBe(createPayload.idempotencyKey);
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('discards stale vyDraft responses across org switch, cache-epoch bump, and projectId switch', async () => {
    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    try {
      const deferredOrg = createDeferred<ProjectChangeOrderVyDraftResult>();
      state.mutationHandlers.set('projects.changeOrders.vyDraft', () => deferredOrg.promise);

      await act(async () => {
        root.render(wrap(<ProjectChangeOrderVyCard projectId={PROJECT_A} />));
      });
      const runBtn = container.querySelector('[data-testid="project-change-order-vy-run"]');
      await act(async () => {
        clickNode(runBtn!);
      });

      // Switch org before promise resolves -> stale response MUST be discarded.
      state.currentOrg = 'org-b';
      await act(async () => {
        deferredOrg.resolve(SAMPLE_RESULT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-change-order-vy-surface"]')).toBeNull();

      // Bump cache epoch before second response resolves -> stale response MUST be discarded.
      state.currentOrg = 'org-a';
      const deferredEpoch = createDeferred<ProjectChangeOrderVyDraftResult>();
      state.mutationHandlers.set('projects.changeOrders.vyDraft', () => deferredEpoch.promise);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-change-order-vy-run"]')!);
      });
      bumpCacheEpoch(state.client);
      await act(async () => {
        deferredEpoch.resolve(SAMPLE_RESULT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-change-order-vy-surface"]')).toBeNull();

      // Switch projectId before third response resolves -> stale response MUST be discarded.
      const deferredProj = createDeferred<ProjectChangeOrderVyDraftResult>();
      state.mutationHandlers.set('projects.changeOrders.vyDraft', () => deferredProj.promise);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="project-change-order-vy-run"]')!);
      });
      await act(async () => {
        root.render(wrap(<ProjectChangeOrderVyCard projectId={PROJECT_B} />));
      });
      await act(async () => {
        deferredProj.resolve(SAMPLE_RESULT);
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="project-change-order-vy-surface"]')).toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('keeps Save enabled and skips stale savedCode when user edits fields while saveDraft is in-flight (#10590)', async () => {
    const onDraftSaved = vi.fn();
    const deferredCreate = createDeferred<ProjectChangeOrderMutateResult>();
    let createAttempt = 0;
    state.mutationHandlers.set('projects.changeOrders.create', async () => {
      createAttempt += 1;
      if (createAttempt === 1) {
        return deferredCreate.promise;
      }
      return {
        changeOrder: {
          id: '01950000-0000-7000-8000-000000000778',
          projectId: PROJECT_A,
          seqNo: 2,
          code: 'CO-002',
          title: 'Edited mid-flight',
          description: SAMPLE_RESULT.draft!.description,
          amountDelta: '2000000.00',
          currency: 'VND',
          hoursDeltaMinutes: 240,
          scheduleDeltaDays: 5,
          status: 'draft',
          portalLinkId: null,
          approvedVia: null,
          esignEnvelopeId: null,
          decisionNote: null,
          decidedByName: null,
          decidedByUserId: null,
          decidedAt: null,
          appliedMilestoneId: null,
          appliedBy: null,
          appliedAt: null,
          tainted: true,
          createdBy: null,
          createdAt: '2026-12-15T10:01:00.000Z',
          updatedAt: '2026-12-15T10:01:00.000Z',
        },
      } satisfies ProjectChangeOrderMutateResult;
    });

    const dom = createScopedDomHarness();
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap(
            <ProjectChangeOrderVyCard
              projectId={PROJECT_A}
              onDraftSaved={onDraftSaved}
              initialResult={SAMPLE_RESULT}
            />,
          ),
        );
      });

      const saveBtn = container.querySelector('[data-testid="project-change-order-vy-save-btn"]');
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        clickNode(saveBtn!);
      });
      expect(state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create')).toHaveLength(1);

      // Edit title while the first save request is still in flight.
      const titleInput = container.querySelector('[data-testid="project-change-order-vy-input-title"]');
      expect(titleInput).not.toBeNull();
      await act(async () => {
        setInputValue(titleInput!, 'Edited mid-flight');
      });

      // Resolve the first save request: list still refreshes, but savedCode must NOT lock the edited form.
      await act(async () => {
        deferredCreate.resolve({
          changeOrder: {
            id: CO_CREATED_ID,
            projectId: PROJECT_A,
            seqNo: 1,
            code: 'CO-001',
            title: SAMPLE_RESULT.draft!.title,
            description: SAMPLE_RESULT.draft!.description,
            amountDelta: '2000000.00',
            currency: 'VND',
            hoursDeltaMinutes: 240,
            scheduleDeltaDays: 5,
            status: 'draft',
            portalLinkId: null,
            approvedVia: null,
            esignEnvelopeId: null,
            decisionNote: null,
            decidedByName: null,
            decidedByUserId: null,
            decidedAt: null,
            appliedMilestoneId: null,
            appliedBy: null,
            appliedAt: null,
            tainted: true,
            createdBy: null,
            createdAt: '2026-12-15T10:00:00.000Z',
            updatedAt: '2026-12-15T10:00:00.000Z',
          },
        } satisfies ProjectChangeOrderMutateResult);
        await Promise.resolve();
      });

      expect(onDraftSaved).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="project-change-order-vy-saved-banner"]')).toBeNull();
      const saveBtnAfter = container.querySelector('[data-testid="project-change-order-vy-save-btn"]');
      expect(saveBtnAfter?.getAttribute('disabled')).toBeNull();

      // User can immediately save the edited draft with a fresh idempotencyKey.
      await act(async () => {
        clickNode(saveBtnAfter!);
        await Promise.resolve();
      });
      const createCalls = state.mutationCalls.filter((c) => c.route === 'projects.changeOrders.create');
      expect(createCalls).toHaveLength(2);
      const firstPayload = createCalls[0]?.input as Record<string, unknown>;
      const secondPayload = createCalls[1]?.input as Record<string, unknown>;
      expect(secondPayload.title).toBe('Edited mid-flight');
      expect(secondPayload.idempotencyKey).not.toBe(firstPayload.idempotencyKey);
      expect(container.querySelector('[data-testid="project-change-order-vy-saved-banner"]')).not.toBeNull();
    } finally {
      await dom.teardownScopedDom();
    }
  });
});
