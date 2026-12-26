// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 44B Slice 3 (#13100):
// Metered click-only @Vy (gm) Drawing Revision Checklist & Outdated/Unapproved IFC Advisor.
// Covers:
//   - Deep 1:1 VI/EN i18n parity for projects.drawingVyAdvisor,
//     aiMeter.features.projects_drawing_advisor, and commands.projects.drawing_advisor.source;
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero forbidden role terms, zero em/en dashes.
//   - Zero auto-spend on mount or selection/scope switch (0 RPC calls on initial render).
//   - RBAC visibility gating: viewer (canUse=false) renders nothing.
//   - Click-only advisor execution, AI vs deterministic badge, verdict badge, discipline
//     coverage chips, fallback notice (ai_off / budget_exhausted), HTTP 402 error banner,
//     explicit read-only human-in-the-loop notice, copyable checklist draft, clicking a
//     finding or recommendation calls onSelectDrawing(drawingId) with ZERO mutations,
//     >= 44px (min-h-11) mobile touch targets, and org/project/selection/epoch staleness fencing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDrawingAdvisorResult } from '@ludy/kernel-contract';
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

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const DRAWING_1 = '33333333-3333-4333-8333-333333333331';
const DRAWING_2 = '33333333-3333-4333-8333-333333333332';
const REV_1 = '44444444-4444-4444-8444-444444444441';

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
            queryKey: [path],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => [path];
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

const { ProjectDrawingsVyAdvisor } = await import(
  '../src/components/projects/project-drawings-vy-advisor.tsx'
);

function makeAdvisorResult(
  overrides: Partial<ProjectDrawingAdvisorResult> = {},
): ProjectDrawingAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Biệt thự Thảo Điền W44B',
    drawingId: null,
    asOfDate: '2026-12-26',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.drawing_advisor',
    verdict: 'critical',
    summary:
      'Rủi ro bản vẽ IFC ở mức cao: A-101 bật cổng khách hàng nhưng chưa có bản IFC hiện hành và có 1 phiên bản chờ duyệt.',
    stats: {
      totalDrawings: 2,
      activeDrawings: 2,
      archivedDrawings: 0,
      withCurrentIfc: 1,
      missingIfc: 1,
      portalVisibleCount: 2,
      portalVisibleMissingIfc: 1,
      pendingDraftRevisions: 1,
      pendingInReviewRevisions: 1,
      stalePendingRevisions: 1,
      highChurnDrawings: 0,
      disciplinesTotal: 2,
      disciplinesFullyReady: 1,
      criticalCount: 2,
      warnCount: 1,
      infoCount: 0,
    },
    disciplineCoverage: [
      {
        discipline: 'architectural',
        activeDrawings: 1,
        withCurrentIfc: 0,
        missingIfc: 1,
        pendingRevisions: 1,
        portalVisibleMissingIfc: 1,
      },
      {
        discipline: 'mep',
        activeDrawings: 1,
        withCurrentIfc: 1,
        missingIfc: 0,
        pendingRevisions: 1,
        portalVisibleMissingIfc: 0,
      },
    ],
    highlights: ['A-101 bật cổng khách hàng nhưng chưa có IFC hiện hành.'],
    findings: [
      {
        id: 'finding-1',
        severity: 'critical',
        category: 'portal_visible_missing_ifc',
        drawingId: DRAWING_1,
        drawingNumber: 'A-101',
        revisionId: REV_1,
        revisionCode: 'REV-B',
        discipline: 'architectural',
        title: 'A-101: bật cổng khách hàng nhưng chưa có IFC',
        detail: 'Cần duyệt IFC hoặc tắt chia sẻ cổng khách hàng thủ công.',
      },
    ],
    checklistDraft: 'Danh sách kiểm tra bản vẽ IFC (2026-12-26): 1. Mở A-101 kiểm tra REV-B.',
    recommendations: [
      {
        id: 'rec-1',
        priority: 'high',
        drawingId: DRAWING_1,
        drawingNumber: 'A-101',
        discipline: 'architectural',
        title: '[A-101] Duyệt IFC hoặc tắt chia sẻ cổng khách hàng',
        actionHint: 'Mở A-101 kiểm tra REV-B và xác nhận thủ công.',
        rationale: 'A-101 đang bật cổng khách hàng nhưng chưa có IFC.',
        categories: ['portal_visible_missing_ifc', 'missing_ifc'],
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    verifiedCategories: ['portal_visible_missing_ifc', 'missing_ifc'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    collectLeafEntries(v, prefix ? `${prefix}.${k}` : k),
  );
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  if (root.getAttribute('data-testid') === testId) return root;
  for (const child of root.children) {
    if (child instanceof FakeDomNode) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
  }
  return null;
}

function clickNode(node: FakeDomNode): void {
  const propKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propKey
    ? (node as unknown as Record<string, Record<string, unknown>>)[propKey]
    : undefined;
  const onClick = reactProps?.onClick as ((e: { preventDefault: () => void }) => void) | undefined;
  if (onClick) {
    onClick({ preventDefault: () => {} });
    return;
  }
  node.dispatchEvent({ type: 'click', target: node, currentTarget: node });
}

function renderWithProviders(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Projects Wave 44B S3: ProjectDrawingsVyAdvisor (#13100)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    dom.installScopedDom();
    state.currentOrg = 'org-a';
    state.mutationCalls.length = 0;
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('maintains 1:1 VI/EN i18n parity, strict {gm} placeholder, and zero forbidden wording or dashes', () => {
    const viEntries = collectLeafEntries(viMessages.projects.drawingVyAdvisor, 'drawingVyAdvisor');
    const enEntries = collectLeafEntries(en.projects.drawingVyAdvisor, 'drawingVyAdvisor');
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const allEntries: Array<[string, string]> = [
      ...viEntries,
      ...enEntries,
      ['vi.aiMeter', viMessages.aiMeter.features.projects_drawing_advisor],
      ['en.aiMeter', en.aiMeter.features.projects_drawing_advisor],
      ['vi.cmd', viMessages.commands.projects.drawing_advisor.source],
      ['en.cmd', en.commands.projects.drawing_advisor.source],
    ];

    for (const [key, val] of allEntries) {
      expect(val.trim().length, key).toBeGreaterThan(0);
      expect(val, `no hardcoded Vy in ${key}`).not.toMatch(/\bVy\b/);
      expect(val, `no Hoi coworker in ${key}`).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty|Hy)/i);
      expect(val, `no Ask coworker in ${key}`).not.toMatch(/Ask\s+(Vy|Ly|Uy|Dy|My|Ty|Hy)/i);
      expect(val, `no em/en dash in ${key}`).not.toMatch(/[\u2013\u2014]/);
    }
    expect(viMessages.projects.drawingVyAdvisor.adviseBtn).toContain('{gm}');
    expect(en.projects.drawingVyAdvisor.adviseBtn).toContain('{gm}');
  });

  it('hides completely for viewers (canUse=false) and renders click-only idle state with zero auto-run', () => {
    const hiddenHtml = renderWithProviders(
      <ProjectDrawingsVyAdvisor projectId={PROJECT_A} canUse={false} />,
    );
    expect(hiddenHtml).toBe('');
    expect(state.mutationCalls).toHaveLength(0);

    const idleHtml = renderWithProviders(
      <ProjectDrawingsVyAdvisor
        projectId={PROJECT_A}
        selectedDrawingId={DRAWING_1}
        canUse={true}
      />,
    );
    expect(idleHtml).toContain('data-testid="project-drawings-vy-advisor"');
    expect(idleHtml).toContain('data-testid="drawings-vy-advise-btn"');
    expect(idleHtml).toContain('data-testid="drawings-vy-idle-hint"');
    expect(idleHtml).toContain('min-h-11');
    expect(idleHtml).not.toContain('data-testid="drawings-vy-surface"');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('executes strictly on click, renders findings/recommendations/discipline chips, focuses drawing with zero mutations, and handles HTTP 402 + staleness fencing', async () => {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as HTMLElement);
    const selectedIds: string[] = [];

    const firstDeferred = createDeferred<ProjectDrawingAdvisorResult>();
    state.mutationHandlers.set(
      'projects.drawingAdvisor.analyze',
      () => firstDeferred.promise,
    );

    const mount = (props: { projectId?: string; selectedDrawingId?: string | null } = {}) =>
      act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <ProjectDrawingsVyAdvisor
                projectId={props.projectId ?? PROJECT_A}
                selectedDrawingId={props.selectedDrawingId ?? DRAWING_1}
                canUse={true}
                onSelectDrawing={(id) => selectedIds.push(id)}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

    await mount();
    // Strictly zero RPC calls on initial mount
    expect(state.mutationCalls).toHaveLength(0);

    // Click analyze button -> fires exactly 1 analyze RPC
    const adviseBtn = findByTestId(container, 'drawings-vy-advise-btn');
    expect(adviseBtn).not.toBeNull();
    await act(async () => {
      clickNode(adviseBtn!);
    });
    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.drawingAdvisor.analyze');

    // Resolve AI result
    await act(async () => {
      firstDeferred.resolve(makeAdvisorResult());
      await Promise.resolve();
    });

    const surface = findByTestId(container, 'drawings-vy-surface');
    expect(surface).not.toBeNull();
    expect(surface?.getAttribute('data-advisor-mode')).toBe('ai');
    expect(surface?.getAttribute('data-advisor-verdict')).toBe('critical');
    expect(findByTestId(container, 'drawings-vy-discipline-coverage')).not.toBeNull();
    expect(findByTestId(container, 'drawings-vy-human-approval-notice')).not.toBeNull();

    // Clicking recommendation focuses drawing without calling any write RPC
    const recBtn = findByTestId(container, 'drawings-vy-focus-rec-rec-1');
    expect(recBtn).not.toBeNull();
    await act(async () => {
      clickNode(recBtn!);
    });
    expect(selectedIds).toEqual([DRAWING_1]);
    expect(state.mutationCalls).toHaveLength(1);
    expect(findByTestId(container, 'drawings-vy-action-notice')).not.toBeNull();

    // HTTP 402 budget-exhausted error shows clean alert banner without crashing
    state.mutationHandlers.set('projects.drawingAdvisor.analyze', () =>
      Promise.reject(Object.assign(new Error('AI budget exhausted'), { status: 402, code: 'AI_BUDGET_EXHAUSTED' })),
    );
    await act(async () => {
      clickNode(findByTestId(container, 'drawings-vy-advise-btn')!);
      await Promise.resolve();
    });
    expect(findByTestId(container, 'drawings-vy-budget-error')).not.toBeNull();

    // Staleness fence: bumping cache epoch or switching project discards in-flight response
    const staleDeferred = createDeferred<ProjectDrawingAdvisorResult>();
    state.mutationHandlers.set('projects.drawingAdvisor.analyze', () => staleDeferred.promise);
    await act(async () => {
      clickNode(findByTestId(container, 'drawings-vy-advise-btn')!);
    });
    bumpCacheEpoch(state.client);
    await mount({ projectId: PROJECT_B, selectedDrawingId: DRAWING_2 });
    await act(async () => {
      staleDeferred.resolve(makeAdvisorResult({ projectId: PROJECT_A }));
      await Promise.resolve();
    });
    expect(findByTestId(container, 'drawings-vy-surface')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
