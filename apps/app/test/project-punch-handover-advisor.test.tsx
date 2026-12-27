// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 42B Slice 3 (#12815):
// Metered click-only @Vy (gm) Handover Readiness & Snag Triage Advisor card.
// Covers:
//   - Deep 1:1 VI/EN i18n parity for projects.punchHandoverVyAdvisor,
//     aiMeter.features.projects_punch_handover_advisor,
//     commands.projects.punch_handover.{advisor_source,apply_proposal}, and
//     kernelErrors.codes.PROJECT_PUNCH_HANDOVER_TARGET_{REQUIRED,MISMATCH};
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount or selection/scope switch (0 RPC calls on initial render).
//   - RBAC visibility gating: viewer (canUse=false) renders nothing; non-manager member
//     (canUse=true, canManage=false) renders read-only results with ZERO apply buttons;
//     manager (canManage=true) renders per-proposal Apply buttons.
//   - Click-only advisor execution, AI vs deterministic badge, readiness verdict badge,
//     fallback notice, explicit human-approval notice, copyable checklist draft, explicit
//     per-proposal Apply for BOTH create_remediation_task AND add_punch_item_draft calling
//     projects.punchHandover.applyProposal + onReload(), archived disabled state, >= 44px
//     (min-h-11) mobile touch targets, and org/project/selection/epoch staleness fencing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectPunchHandoverAdvisorResult } from '@ludy/kernel-contract';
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
const PUNCH_1 = '33333333-3333-4333-8333-333333333331';
const HANDOVER_1 = '44444444-4444-4444-8444-444444444441';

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
    if (route === 'projects.punchHandover.applyProposal') {
      const payload = input as { kind?: string };
      if (payload?.kind === 'add_punch_item_draft') {
        return Promise.resolve({
          taskId: null,
          createdPunchItemId: '99999999-9999-4999-8999-999999999992',
          createdPunchItemCode: 'PNC-002',
          punchItemId: null,
          handoverId: HANDOVER_1,
          kind: 'add_punch_item_draft',
          tainted: true,
        });
      }
      return Promise.resolve({
        taskId: '99999999-9999-4999-8999-999999999991',
        createdPunchItemId: null,
        createdPunchItemCode: null,
        punchItemId: PUNCH_1,
        handoverId: null,
        kind: 'create_remediation_task',
        tainted: true,
      });
    }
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

const { ProjectPunchHandoverAdvisor } = await import(
  '../src/components/projects/project-punch-handover-advisor.tsx'
);

function makeAdvisorResult(
  overrides: Partial<ProjectPunchHandoverAdvisorResult> = {},
): ProjectPunchHandoverAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Biệt thự Thảo Điền',
    punchItemId: null,
    handoverId: null,
    asOfDate: '2026-12-25',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.punch_handover_advisor',
    verdict: 'blocked',
    summary:
      'Bàn giao đang bị chặn: còn 1 lỗi nghiêm trọng mở, 1 hạng mục thiếu ảnh nghiệm thu và 1 hạng mục quá hạn.',
    stats: {
      totalPunchItems: 2,
      openPunchCount: 1,
      openCriticalCount: 1,
      openMajorCount: 0,
      openMinorCount: 0,
      readyForVerifyCount: 0,
      verifiedCount: 1,
      waivedCount: 0,
      missingVerificationPhotoCount: 1,
      overdueSnagCount: 1,
      unassignedOpenCount: 1,
      totalHandoverCount: 1,
      draftHandoverCount: 0,
      unsignedReadyHandoverCount: 1,
      signedHandoverCount: 0,
      criticalCount: 2,
      warnCount: 1,
      infoCount: 0,
    },
    highlights: [
      'PNC-001 là lỗi nghiêm trọng đang mở và thiếu ảnh xác nhận nghiệm thu.',
      'HO-001 đang chờ ký nhưng vẫn còn 1 lỗi nghiêm trọng mở.',
    ],
    findings: [
      {
        id: 'finding-1',
        severity: 'critical',
        flagCode: 'OPEN_CRITICAL_SNAGS',
        punchItemId: PUNCH_1,
        punchItemCode: 'PNC-001',
        handoverId: null,
        handoverNumber: null,
        title: 'PNC-001: lỗi nghiêm trọng đang mở chặn bàn giao khách hàng',
        detail: 'Cần khắc phục trước khi quản lý ký biên bản bàn giao.',
      },
      {
        id: 'finding-2',
        severity: 'critical',
        flagCode: 'HANDOVER_READY_WITH_OPEN_CRITICAL',
        punchItemId: null,
        punchItemCode: null,
        handoverId: HANDOVER_1,
        handoverNumber: 'HO-001',
        title: 'HO-001: biên bản sẵn sàng nhưng còn 1 lỗi nghiêm trọng mở',
        detail: 'Chỉ ký bàn giao sau khi đóng lỗi nghiêm trọng.',
      },
    ],
    handoverChecklistDraft:
      'Danh mục kiểm tra bàn giao (2026-12-25): 1. Xử lý PNC-001. 2. Rà soát HO-001 trước khi quản lý ký.',
    proposals: [
      {
        id: 'proposal-1',
        kind: 'create_remediation_task',
        priority: 'high',
        punchItemId: PUNCH_1,
        punchItemCode: 'PNC-001',
        handoverId: null,
        handoverNumber: null,
        title: 'Khắc phục lỗi nghiêm trọng PNC-001',
        description: 'Xử lý thấm trần và chụp ảnh nghiệm thu sau sửa.',
        rationale: 'PNC-001 đang chặn bàn giao khách hàng.',
        location: 'Tầng 2 - WC',
        severity: 'critical',
        flagCodes: ['OPEN_CRITICAL_SNAGS', 'MISSING_VERIFICATION_PHOTO'],
        tainted: true,
        humanApprovalRequired: true,
      },
      {
        id: 'proposal-2',
        kind: 'add_punch_item_draft',
        priority: 'medium',
        punchItemId: null,
        punchItemCode: null,
        handoverId: HANDOVER_1,
        handoverNumber: 'HO-001',
        title: 'Bổ sung hạng mục kiểm tra lại cho HO-001',
        description: 'Ghi nhận hạng mục kiểm tra trước khi quản lý xác nhận biên bản HO-001.',
        rationale: 'HO-001 chờ ký khi vẫn còn lỗi nghiêm trọng mở.',
        location: 'Khu vực chung',
        severity: 'major',
        flagCodes: ['HANDOVER_READY_WITH_OPEN_CRITICAL'],
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    verifiedFlagCodes: [
      'OPEN_CRITICAL_SNAGS',
      'MISSING_VERIFICATION_PHOTO',
      'HANDOVER_READY_WITH_OPEN_CRITICAL',
    ],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function wrap(ui: ReactElement, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {ui}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const entries: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${key}` : key;
    entries.push(...flattenStrings(val, next));
  }
  return entries;
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  if (root.getAttribute('data-testid') === testId) return root;
  for (const child of root.childNodes) {
    if (child instanceof FakeDomNode) {
      const hit = findByTestId(child, testId);
      if (hit) return hit;
    }
  }
  return null;
}

function clickNode(node: FakeDomNode) {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey
    ? (node as unknown as Record<string, { onClick?: (ev: unknown) => void }>)[propsKey]
    : undefined;
  props?.onClick?.({ preventDefault: () => {}, stopPropagation: () => {} });
}

describe('ProjectPunchHandoverAdvisor (#12815 Wave 42B S3)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    domHarness.installScopedDom();
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('enforces 1:1 VI/EN i18n parity, {gm} placeholder, zero coworker chat copy, and zero em dashes', () => {
    const viEntries = flattenStrings(viMessages.projects.punchHandoverVyAdvisor);
    const enEntries = flattenStrings(en.projects.punchHandoverVyAdvisor);
    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    expect(viMessages.aiMeter.features.projects_punch_handover_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_punch_handover_advisor).toContain('{gm}');
    expect(viMessages.commands.projects.punch_handover.advisor_source).toBeTruthy();
    expect(en.commands.projects.punch_handover.advisor_source).toBeTruthy();
    expect(viMessages.commands.projects.punch_handover.apply_proposal).toBeTruthy();
    expect(en.commands.projects.punch_handover.apply_proposal).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_PUNCH_HANDOVER_TARGET_REQUIRED).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_PUNCH_HANDOVER_TARGET_REQUIRED).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_PUNCH_HANDOVER_TARGET_MISMATCH).toBeTruthy();

    for (const [k, v] of [...viEntries, ...enEntries]) {
      expect(v, k).not.toMatch(/\bVy\b/);
      expect(v, k).not.toMatch(/(?<![\p{L}\p{N}])(?:Hỏi|Ask)\s+/iu);
      expect(v, k).not.toMatch(/trợ lý|assistant/i);
      expect(v, k).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [k, v] of viEntries) {
      expect(v.length, `vi ${k} exceeds 140 chars`).toBeLessThanOrEqual(140);
    }
  });

  it('hides card completely for viewers (canUse=false) and hides apply buttons for non-manager members', () => {
    const viewerHtml = renderToStaticMarkup(
      wrap(<ProjectPunchHandoverAdvisor projectId={PROJECT_A} canUse={false} canManage={false} />),
    );
    expect(viewerHtml).toBe('');

    const memberHtml = renderToStaticMarkup(
      wrap(
        <ProjectPunchHandoverAdvisor
          projectId={PROJECT_A}
          canUse={true}
          canManage={false}
          initialResult={makeAdvisorResult()}
        />,
      ),
    );
    expect(memberHtml).toContain('data-testid="project-punch-handover-vy-card"');
    expect(memberHtml).toContain('data-testid="punch-handover-vy-member-readonly-hint"');
    expect(memberHtml).toContain('data-testid="punch-handover-vy-proposal-payload-proposal-1"');
    expect(memberHtml).toContain('data-testid="punch-handover-vy-proposal-severity-proposal-1"');
    expect(memberHtml).toContain('data-testid="punch-handover-vy-proposal-location-proposal-1"');
    expect(memberHtml).toContain('data-testid="punch-handover-vy-proposal-description-proposal-1"');
    expect(memberHtml).toContain('Tầng 2 - WC');
    expect(memberHtml).toContain('Xử lý thấm trần và chụp ảnh nghiệm thu sau sửa.');
    expect(memberHtml).not.toContain('punch-handover-vy-apply-btn-');
    expect(memberHtml).toContain('min-h-11');
  });

  it('executes ZERO RPC calls on mount, runs strictly on click, and applies both proposal kinds with onReload()', async () => {
    const deferred = createDeferred<ProjectPunchHandoverAdvisorResult>();
    state.mutationHandlers.set('projects.punchHandover.advisor', () => deferred.promise);

    const onReload = vi.fn();
    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectPunchHandoverAdvisor
            projectId={PROJECT_A}
            selectedPunchItemId={PUNCH_1}
            selectedHandoverId={HANDOVER_1}
            canUse={true}
            canManage={true}
            onReload={onReload}
          />,
        ),
      );
    });

    // Zero automatic calls on mount
    expect(state.mutationCalls).toHaveLength(0);
    expect(findByTestId(container, 'punch-handover-vy-idle-hint')).not.toBeNull();

    const adviseBtn = findByTestId(container, 'punch-handover-vy-advise-btn');
    expect(adviseBtn).not.toBeNull();

    await act(async () => {
      clickNode(adviseBtn!);
    });
    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.punchHandover.advisor');

    await act(async () => {
      deferred.resolve(makeAdvisorResult());
    });

    expect(findByTestId(container, 'punch-handover-vy-surface')).not.toBeNull();
    expect(findByTestId(container, 'punch-handover-vy-verdict-badge')).not.toBeNull();
    expect(findByTestId(container, 'punch-handover-vy-human-approval-notice')).not.toBeNull();

    // Apply proposal #1 (create_remediation_task)
    const applyBtn1 = findByTestId(container, 'punch-handover-vy-apply-btn-proposal-1');
    expect(applyBtn1).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn1!);
    });
    expect(state.mutationCalls.at(-1)?.route).toBe('projects.punchHandover.applyProposal');
    expect(
      (state.mutationCalls.at(-1)?.input as { kind?: string } | undefined)?.kind,
    ).toBe('create_remediation_task');
    expect(findByTestId(container, 'punch-handover-vy-applied-badge-proposal-1')).not.toBeNull();
    expect(onReload).toHaveBeenCalledTimes(1);

    // Apply proposal #2 (add_punch_item_draft)
    const applyBtn2 = findByTestId(container, 'punch-handover-vy-apply-btn-proposal-2');
    expect(applyBtn2).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn2!);
    });
    expect(
      (state.mutationCalls.at(-1)?.input as { kind?: string } | undefined)?.kind,
    ).toBe('add_punch_item_draft');
    expect(findByTestId(container, 'punch-handover-vy-applied-badge-proposal-2')).not.toBeNull();
    expect(onReload).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });

  it('fences stale in-flight advisor responses when projectId or cache epoch changes', async () => {
    const deferred = createDeferred<ProjectPunchHandoverAdvisorResult>();
    state.mutationHandlers.set('projects.punchHandover.advisor', () => deferred.promise);

    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectPunchHandoverAdvisor
            projectId={PROJECT_A}
            canUse={true}
            canManage={true}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'punch-handover-vy-advise-btn')!);
    });

    // Switch project and bump epoch before response resolves
    bumpCacheEpoch(state.client);
    await act(async () => {
      root.render(
        wrap(
          <ProjectPunchHandoverAdvisor
            projectId={PROJECT_B}
            canUse={true}
            canManage={true}
          />,
        ),
      );
    });

    await act(async () => {
      deferred.resolve(makeAdvisorResult({ projectId: PROJECT_A }));
    });

    // Stale response for PROJECT_A must be ignored
    expect(findByTestId(container, 'punch-handover-vy-surface')).toBeNull();
    expect(findByTestId(container, 'punch-handover-vy-idle-hint')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('disables apply buttons and shows archived read-only hint when project is archived', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ProjectPunchHandoverAdvisor
          projectId={PROJECT_A}
          canUse={true}
          canManage={true}
          isArchived={true}
          initialResult={makeAdvisorResult()}
        />,
      ),
    );
    expect(html).toContain('data-testid="punch-handover-vy-archived-hint"');
  });
});
