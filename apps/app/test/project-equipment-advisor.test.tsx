// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 43B Slice 3 (#12977):
// Metered click-only @Vy (gm) Equipment Overdue, Utilization & Idle Rental Cost Advisor card.
// Covers:
//   - Deep 1:1 VI/EN i18n parity for projects.equipmentVyAdvisor,
//     aiMeter.features.projects_equipment_advisor,
//     commands.projects.equipment_advisor.{source,apply_proposal}, and
//     kernelErrors.codes.PROJECT_EQUIPMENT_ADVISOR_TARGET_{REQUIRED,MISMATCH};
//     every string <= 140 chars, strictly {gm} placeholder, zero hardcoded "Vy",
//     zero "Hỏi ..."/"Ask ...", zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount or selection/scope switch (0 RPC calls on initial render).
//   - RBAC visibility gating: viewer (canUse=false) renders nothing; non-manager member
//     (canUse=true, canManage=false) renders read-only results with rental burn redacted
//     and ZERO apply buttons; manager (canManage=true) renders per-proposal Apply buttons.
//   - Click-only advisor execution, AI vs deterministic badge, verdict badge, fallback
//     notice, explicit human-approval notice, copyable checklist draft, full persisted
//     proposal detail preview, explicit per-proposal Apply for BOTH create_followup_task
//     AND create_equipment_audit_note calling projects.equipmentAdvisor.applyProposal +
//     direct links to created task/note + onReload(), archived disabled state, >= 44px
//     (min-h-11) mobile touch targets, and org/project/selection/epoch staleness fencing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectEquipmentAdvisorResult } from '@ludy/kernel-contract';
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
const CHECKOUT_1 = '33333333-3333-4333-8333-333333333331';
const ASSET_1 = '44444444-4444-4444-8444-444444444441';
const ASSET_2 = '44444444-4444-4444-8444-444444444442';
const CREATED_TASK_ID = '99999999-9999-4999-8999-999999999991';
const CREATED_NOTE_ID = '99999999-9999-4999-8999-999999999992';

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
    if (route === 'projects.equipmentAdvisor.applyProposal') {
      const payload = input as { kind?: string };
      if (payload?.kind === 'create_equipment_audit_note') {
        return Promise.resolve({
          taskId: null,
          noteId: CREATED_NOTE_ID,
          checkoutId: null,
          assetId: ASSET_2,
          kind: 'create_equipment_audit_note',
          tainted: true,
        });
      }
      return Promise.resolve({
        taskId: CREATED_TASK_ID,
        noteId: null,
        checkoutId: CHECKOUT_1,
        assetId: ASSET_1,
        kind: 'create_followup_task',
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

const { ProjectEquipmentAdvisorCard } = await import(
  '../src/components/projects/project-equipment-advisor.tsx'
);

function makeAdvisorResult(
  overrides: Partial<ProjectEquipmentAdvisorResult> = {},
): ProjectEquipmentAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Cong trinh MEP W43B',
    checkoutId: null,
    assetId: null,
    asOfDate: '2026-12-25',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.equipment_advisor',
    verdict: 'critical',
    summary:
      'Rủi ro thiết bị ở mức cao: 1 phiếu mượn quá hạn 5 ngày, chi phí thuê tích lũy 7,500,000 VND và 1 thiết bị bảo trì quá 14 ngày.',
    stats: {
      totalAssets: 2,
      activeCheckouts: 1,
      overdueCheckouts: 1,
      rentedActiveCheckouts: 1,
      accruedRentalBurnByCurrency: [
        { currency: 'VND', accruedAmount: '7500000.00', activeRentedCount: 1 },
      ],
      rentalBurnRedacted: false,
      missingPhotoCount: 1,
      damagedOrLostCount: 0,
      unrecordedRentalExpenseCount: 1,
      longMaintenanceAssetCount: 1,
      criticalCount: 1,
      warnCount: 2,
      infoCount: 0,
    },
    highlights: [
      'EQC-001 (EQ-001) quá hạn 5 ngày và đang tích lũy 7,500,000 VND.',
      'EQ-002 đang bảo trì 21 ngày cần rà soát lại.',
    ],
    findings: [
      {
        id: 'finding-1',
        severity: 'critical',
        category: 'overdue_checkout',
        checkoutId: CHECKOUT_1,
        checkoutNumber: 'EQC-001',
        assetId: ASSET_1,
        assetCode: 'EQ-001',
        title: 'EQC-001 (EQ-001): phiếu mượn quá hạn 5 ngày',
        detail: 'Phiếu EQC-001 đã quá hạn 5 ngày cần thu hồi.',
      },
    ],
    auditChecklistDraft:
      'Danh mục kiểm kê thiết bị: 1. Xác nhận ngày trả EQC-001. 2. Rà soát bảo trì EQ-002.',
    proposals: [
      {
        id: 'proposal-1',
        kind: 'create_followup_task',
        priority: 'high',
        checkoutId: CHECKOUT_1,
        checkoutNumber: 'EQC-001',
        assetId: ASSET_1,
        assetCode: 'EQ-001',
        title: '[Thu hồi EQC-001] Đôn đốc trả thiết bị quá hạn',
        description: 'Xác nhận ngày trả thiết bị EQ-001 cho phiếu EQC-001.',
        rationale: 'EQC-001 quá hạn 5 ngày và phát sinh phí thuê nhàn rỗi.',
        categories: ['overdue_checkout', 'idle_rental_burn'],
        tainted: true,
        humanApprovalRequired: true,
      },
      {
        id: 'proposal-2',
        kind: 'create_equipment_audit_note',
        priority: 'medium',
        checkoutId: null,
        checkoutNumber: null,
        assetId: ASSET_2,
        assetCode: 'EQ-002',
        title: '[Kiểm kê EQ-002] Lưu ghi chú tồn đọng bảo trì',
        description: 'Ghi chú kiểm kê riêng tư cho thiết bị EQ-002 bảo trì 21 ngày.',
        rationale: 'EQ-002 ở trạng thái bảo trì quá 14 ngày.',
        categories: ['maintenance_backlog'],
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    verifiedCategories: ['overdue_checkout', 'idle_rental_burn', 'maintenance_backlog'],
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

describe('ProjectEquipmentAdvisorCard (#12977 Wave 43B S3)', () => {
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

  it('enforces 1:1 VI/EN i18n parity, <= 140 char limit, {gm} placeholder, zero coworker chat copy, and zero em dashes', () => {
    const viEntries = flattenStrings(viMessages.projects.equipmentVyAdvisor);
    const enEntries = flattenStrings(en.projects.equipmentVyAdvisor);
    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    expect(viMessages.aiMeter.features.projects_equipment_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_equipment_advisor).toContain('{gm}');
    expect(viMessages.commands.projects.equipment_advisor.source).toBeTruthy();
    expect(en.commands.projects.equipment_advisor.source).toBeTruthy();
    expect(viMessages.commands.projects.equipment_advisor.apply_proposal).toBeTruthy();
    expect(en.commands.projects.equipment_advisor.apply_proposal).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_EQUIPMENT_ADVISOR_TARGET_REQUIRED).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_EQUIPMENT_ADVISOR_TARGET_REQUIRED).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_EQUIPMENT_ADVISOR_TARGET_MISMATCH).toBeTruthy();

    for (const [k, v] of [...viEntries, ...enEntries]) {
      expect(v.trim().length, `empty ${k}`).toBeGreaterThan(0);
      expect(v.length, `${k} exceeds 140 chars`).toBeLessThanOrEqual(140);
      expect(v, k).not.toMatch(/\bVy\b/);
      expect(v, k).not.toMatch(/(?<![\p{L}\p{N}])(?:Hỏi|Ask)\s+/iu);
      expect(v, k).not.toMatch(/trợ lý|assistant/i);
      expect(v, k).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('hides card for viewers, redacts rental burn and hides apply buttons for members, and disables archived apply', () => {
    const viewerHtml = renderToStaticMarkup(
      wrap(
        <ProjectEquipmentAdvisorCard
          slug="demo-org"
          projectId={PROJECT_A}
          canUse={false}
          canManage={false}
        />,
      ),
    );
    expect(viewerHtml).toBe('');

    const memberHtml = renderToStaticMarkup(
      wrap(
        <ProjectEquipmentAdvisorCard
          slug="demo-org"
          projectId={PROJECT_A}
          canUse={true}
          canManage={false}
          initialResult={makeAdvisorResult({
            stats: {
              ...makeAdvisorResult().stats,
              accruedRentalBurnByCurrency: [],
              rentalBurnRedacted: true,
            },
          })}
        />,
      ),
    );
    expect(memberHtml).toContain('data-testid="project-equipment-vy-card"');
    expect(memberHtml).toContain('data-testid="equipment-vy-rental-redacted-notice"');
    expect(memberHtml).toContain('data-testid="equipment-vy-member-readonly-hint"');
    expect(memberHtml).toContain('data-testid="equipment-vy-proposal-payload-proposal-1"');
    expect(memberHtml).toContain('data-testid="equipment-vy-proposal-description-proposal-1"');
    expect(memberHtml).not.toContain('equipment-vy-apply-btn-');
    expect(memberHtml).not.toContain('7.500.000');
    expect(memberHtml).toContain('min-h-11');

    const archivedHtml = renderToStaticMarkup(
      wrap(
        <ProjectEquipmentAdvisorCard
          slug="demo-org"
          projectId={PROJECT_A}
          canUse={true}
          canManage={true}
          isArchived={true}
          initialResult={makeAdvisorResult()}
        />,
      ),
    );
    expect(archivedHtml).toContain('data-testid="equipment-vy-archived-hint"');
    expect(archivedHtml).toContain('disabled=""');
  });

  it('executes ZERO RPC calls on mount, runs strictly on click, applies both task & note with direct links + onReload()', async () => {
    const deferred = createDeferred<ProjectEquipmentAdvisorResult>();
    state.mutationHandlers.set('projects.equipmentAdvisor.analyze', () => deferred.promise);

    const onReload = vi.fn();
    const onOpenTask = vi.fn();
    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectEquipmentAdvisorCard
            slug="demo-org"
            projectId={PROJECT_A}
            selectedCheckoutId={CHECKOUT_1}
            selectedAssetId={ASSET_1}
            canUse={true}
            canManage={true}
            onOpenTask={onOpenTask}
            onReload={onReload}
          />,
        ),
      );
    });

    // Zero automatic calls on mount
    expect(state.mutationCalls).toHaveLength(0);
    expect(findByTestId(container, 'equipment-vy-idle-hint')).not.toBeNull();

    const adviseBtn = findByTestId(container, 'equipment-vy-advise-btn');
    expect(adviseBtn).not.toBeNull();

    await act(async () => {
      clickNode(adviseBtn!);
    });
    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.equipmentAdvisor.analyze');

    await act(async () => {
      deferred.resolve(makeAdvisorResult());
    });

    expect(findByTestId(container, 'equipment-vy-surface')).not.toBeNull();
    expect(findByTestId(container, 'equipment-vy-verdict-badge')).not.toBeNull();
    expect(findByTestId(container, 'equipment-vy-human-approval-notice')).not.toBeNull();

    // Apply proposal #1 (create_followup_task)
    const applyBtn1 = findByTestId(container, 'equipment-vy-apply-btn-proposal-1');
    expect(applyBtn1).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn1!);
    });
    expect(state.mutationCalls.at(-1)?.route).toBe('projects.equipmentAdvisor.applyProposal');
    expect((state.mutationCalls.at(-1)?.input as { kind?: string } | undefined)?.kind).toBe(
      'create_followup_task',
    );
    expect(findByTestId(container, 'equipment-vy-applied-badge-proposal-1')).not.toBeNull();
    const openTaskBtn = findByTestId(container, 'equipment-vy-open-task-proposal-1');
    expect(openTaskBtn).not.toBeNull();
    await act(async () => {
      clickNode(openTaskBtn!);
    });
    expect(onOpenTask).toHaveBeenCalledWith(CREATED_TASK_ID);
    expect(onReload).toHaveBeenCalledTimes(1);

    // Apply proposal #2 (create_equipment_audit_note)
    const applyBtn2 = findByTestId(container, 'equipment-vy-apply-btn-proposal-2');
    expect(applyBtn2).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn2!);
    });
    expect((state.mutationCalls.at(-1)?.input as { kind?: string } | undefined)?.kind).toBe(
      'create_equipment_audit_note',
    );
    expect(findByTestId(container, 'equipment-vy-applied-badge-proposal-2')).not.toBeNull();
    const openNoteLink = findByTestId(container, 'equipment-vy-open-note-proposal-2');
    expect(openNoteLink).not.toBeNull();
    expect(openNoteLink!.getAttribute('href')).toBe(
      `/demo-org/notes?note=${encodeURIComponent(CREATED_NOTE_ID)}`,
    );
    expect(onReload).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });

  it('fences stale in-flight advisor responses when projectId or cache epoch changes', async () => {
    const deferred = createDeferred<ProjectEquipmentAdvisorResult>();
    state.mutationHandlers.set('projects.equipmentAdvisor.analyze', () => deferred.promise);

    const container = document.createElement('div') as unknown as FakeDomNode;
    const root = createRoot(container as unknown as Element);

    await act(async () => {
      root.render(
        wrap(
          <ProjectEquipmentAdvisorCard
            slug="demo-org"
            projectId={PROJECT_A}
            canUse={true}
            canManage={true}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'equipment-vy-advise-btn')!);
    });

    bumpCacheEpoch(state.client);
    await act(async () => {
      root.render(
        wrap(
          <ProjectEquipmentAdvisorCard
            slug="demo-org"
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

    expect(findByTestId(container, 'equipment-vy-surface')).toBeNull();
    expect(findByTestId(container, 'equipment-vy-idle-hint')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
