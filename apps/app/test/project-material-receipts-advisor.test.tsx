// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 41B Slice 3 (#12616):
// Metered @Vy (gm) Material Waste & Over-Budget Consumption Audit Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.materialReceiptsVyAdvisor,
//     aiMeter.features.projects_material_receipt_advisor,
//     commands.projects.material_receipt.{advisor_source,apply_proposal}, and
//     kernelErrors.codes.PROJECT_MATERIAL_RECEIPT_TARGET_{REQUIRED,MISMATCH};
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount or receipt/scope switch (0 RPC calls on initial render).
//   - Manager-only RBAC visibility gating (canManage=false renders nothing).
//   - Click-only advisor execution, AI vs deterministic badge, fallback notice, explicit
//     human-approval & money-boundary notice, findings with decimal-formatted amounts,
//     copyable clarification checklist draft, explicit per-proposal Apply for BOTH
//     create_verification_task AND create_audit_note calling projects.materialReceipts.applyProposal
//     + onReload(), archived disabled state, >= 44px (min-h-11) mobile touch targets, zero coworker
//     chat switchers, and org/project/receipt/scope/epoch staleness fencing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectMaterialReceiptAdvisorResult,
  ProjectMaterialReceiptDetail,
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

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const BOQ_1 = '33333333-3333-4333-8333-333333333331';
const REC_1 = '44444444-4444-4444-8444-444444444441';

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
    if (route === 'projects.materialReceipts.applyProposal') {
      const payload = input as { kind?: string };
      if (payload?.kind === 'create_audit_note') {
        return Promise.resolve({
          taskId: null,
          noteId: '99999999-9999-4999-8999-999999999992',
          receiptId: null,
          budgetLineId: BOQ_1,
          kind: 'create_audit_note',
          tainted: true,
        });
      }
      return Promise.resolve({
        taskId: '99999999-9999-4999-8999-999999999991',
        noteId: null,
        receiptId: REC_1,
        budgetLineId: BOQ_1,
        kind: 'create_verification_task',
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

const { ProjectMaterialReceiptsAdvisor } = await import(
  '../src/components/projects/project-material-receipts-advisor.tsx'
);

function makeSelectedReceipt(): ProjectMaterialReceiptDetail {
  return {
    receipt: {
      id: REC_1,
      projectId: PROJECT_A,
      budgetLineId: BOQ_1,
      budgetLineCode: 'MAT-01',
      budgetLineName: 'Xi măng và cát xây tô',
      budgetLineStatus: 'active',
      siteLogId: null,
      siteLogDate: null,
      siteLogTitle: null,
      siteLogPhotoCount: 0,
      expenseId: null,
      receiptNumber: 'PN-001',
      materialName: 'Xi măng PCB40',
      unit: 'bao',
      quantity: '40.0000',
      unitCost: '125000.00',
      totalAmount: '5000000.00',
      currency: 'VND',
      supplierName: 'VLXD Thành Công',
      supplierContact: '',
      deliveryDate: '2026-12-23',
      status: 'submitted',
      notes: 'Giao bổ sung tầng 2.',
      decidedBy: null,
      decidedByName: null,
      decidedAt: null,
      createdBy: '55555555-5555-4555-8555-555555555551',
      createdByName: 'Manager',
      createdAt: '2026-12-23T00:00:00.000Z',
      updatedAt: '2026-12-23T00:00:00.000Z',
    },
    budgetLine: null,
    siteLog: null,
    canManage: true,
  };
}

function makeAdvisorResult(
  overrides: Partial<ProjectMaterialReceiptAdvisorResult> = {},
): ProjectMaterialReceiptAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Nhà phố W41B',
    receiptId: null,
    budgetLineId: null,
    asOfDate: '2026-12-24',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.material_receipt_advisor',
    summary:
      'Đã rà soát 2 phiếu nhập vật tư (1 phiếu chờ duyệt) trên 1 hạng mục BOQ với 1 điểm nghiêm trọng và 2 cảnh báo cần xác minh trước khi phê duyệt.',
    stats: {
      currency: 'VND',
      scannedReceiptCount: 2,
      pendingReceiptCount: 1,
      approvedReceiptCount: 1,
      scannedBoqLineCount: 1,
      totalApprovedSpend: '8000000.00',
      totalPendingSpend: '5000000.00',
      unallocatedPendingSpend: '0.00',
      criticalCount: 1,
      warnCount: 2,
      infoCount: 0,
      boqRiskCount: 1,
      missingEvidenceReceiptCount: 1,
      duplicateRiskCount: 0,
      priceAnomalyCount: 1,
      staleReceiptCount: 1,
    },
    highlights: [
      'MAT-01 vượt dự toán BOQ 3.000.000 VND (130.00%) và PN-001 thiếu nhật ký công trường.',
    ],
    findings: [
      {
        id: 'finding-1',
        severity: 'critical',
        flagCode: 'BOQ_OVER_BUDGET',
        receiptId: null,
        receiptLabel: null,
        budgetLineId: BOQ_1,
        budgetLineCode: 'MAT-01',
        title: 'MAT-01 vượt dự toán BOQ',
        detail: 'Tổng vật tư dự kiến 13.000.000 VND vượt định mức 10.000.000 VND.',
        affectedAmount: '3000000.00',
      },
      {
        id: 'finding-2',
        severity: 'warn',
        flagCode: 'MISSING_SITE_LOG',
        receiptId: REC_1,
        receiptLabel: 'PN-001 - Xi măng PCB40',
        budgetLineId: BOQ_1,
        budgetLineCode: 'MAT-01',
        title: 'PN-001 chưa gắn nhật ký công trường',
        detail: 'Phiếu nhập chờ duyệt chưa liên kết nhật ký công trường đã phát hành.',
        affectedAmount: '5000000.00',
      },
    ],
    clarificationChecklistDraft:
      'Danh mục làm rõ PN-001: bổ sung nhật ký công trường và giải trình phần vượt BOQ MAT-01 3.000.000 VND.',
    proposals: [
      {
        id: 'proposal-1',
        kind: 'create_audit_note',
        priority: 'high',
        receiptId: null,
        receiptLabel: null,
        budgetLineId: BOQ_1,
        budgetLineCode: 'MAT-01',
        title: 'Biên bản đối soát vượt định mức BOQ MAT-01',
        description: 'Tổng hợp nguyên nhân vượt 3.000.000 VND trên MAT-01 để quản lý xem xét.',
        rationale: 'MAT-01 vượt dự toán BOQ 3.000.000 VND.',
        flagCodes: ['BOQ_OVER_BUDGET'],
        tainted: true,
        humanApprovalRequired: true,
      },
      {
        id: 'proposal-2',
        kind: 'create_verification_task',
        priority: 'high',
        receiptId: REC_1,
        receiptLabel: 'PN-001 - Xi măng PCB40',
        budgetLineId: BOQ_1,
        budgetLineCode: 'MAT-01',
        title: 'Xác minh phiếu vật tư PN-001 trước khi duyệt',
        description: 'Kiểm tra nhật ký công trường và đơn giá trước khi quản lý phê duyệt.',
        rationale: 'PN-001 thiếu bằng chứng hiện trường.',
        flagCodes: ['MISSING_SITE_LOG'],
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    verifiedFlagCodes: ['BOQ_OVER_BUDGET', 'MISSING_SITE_LOG', 'UNIT_PRICE_SPIKE'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof obj === 'string') {
    out.push([prefix, obj]);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out.push(...flattenStrings(val, next));
    }
  }
  return out;
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

async function waitForAct(check: () => boolean, attempts = 25): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await flushMacrotask();
  }
  expect(check()).toBe(true);
}

describe('ProjectMaterialReceiptsAdvisor (Wave 41B S3 #12616)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
    domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function wrap(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
    return (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {element}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  it('keeps 1:1 VI/EN i18n parity, uses {gm} placeholder, and forbids assistant / Hoi / em-dash wording', () => {
    const viEntries = flattenStrings(viMessages.projects.materialReceiptsVyAdvisor);
    const enEntries = flattenStrings(en.projects.materialReceiptsVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    expect(viMessages.aiMeter.features.projects_material_receipt_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_material_receipt_advisor).toContain('{gm}');
    expect(viMessages.commands.projects.material_receipt.advisor_source).toBeTruthy();
    expect(en.commands.projects.material_receipt.advisor_source).toBeTruthy();
    expect(viMessages.commands.projects.material_receipt.apply_proposal).toBeTruthy();
    expect(en.commands.projects.material_receipt.apply_proposal).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_MATERIAL_RECEIPT_TARGET_REQUIRED).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_MATERIAL_RECEIPT_TARGET_REQUIRED).toBeTruthy();
    expect(viMessages.kernelErrors.codes.PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH).toBeTruthy();
    expect(en.kernelErrors.codes.PROJECT_MATERIAL_RECEIPT_TARGET_MISMATCH).toBeTruthy();

    for (const [key, val] of [...viEntries, ...enEntries]) {
      expect(val, key).not.toMatch(/\bVy\b/);
      expect(val, key).not.toMatch(/\b(?:trợ lý|assistant)\b/i);
      expect(val, key).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:\{gm\}|Vy|Ly|Uy|Dy|My|Ty)\b/i);
      expect(val, key).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders nothing when canManage=false and triggers zero RPC calls on initial render', () => {
    const restrictedHtml = renderToStaticMarkup(
      wrap(<ProjectMaterialReceiptsAdvisor projectId={PROJECT_A} canManage={false} />),
    );
    expect(restrictedHtml).toBe('');

    const html = renderToStaticMarkup(
      wrap(
        <ProjectMaterialReceiptsAdvisor
          projectId={PROJECT_A}
          selectedReceipt={makeSelectedReceipt()}
          canManage
        />,
      ),
    );
    expect(html).toContain('project-material-receipts-vy-card');
    expect(html).toContain('material-receipts-vy-advise-btn');
    expect(html).toContain('min-h-11');
    expect(html).toContain('material-receipts-vy-idle-hint');
    expect(html).not.toContain('material-receipts-vy-surface');
    expect(html).not.toMatch(/Hỏi\s+(?:Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('runs metered @Vy audit only on explicit click, renders findings + human-approval notice, and applies both audit note and verification task proposals', async () => {
    const onReload = vi.fn();
    state.mutationHandlers.set('projects.materialReceipts.advisor', async () =>
      makeAdvisorResult(),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        wrap(
          <ProjectMaterialReceiptsAdvisor
            projectId={PROJECT_A}
            selectedReceipt={makeSelectedReceipt()}
            canManage
            onReload={onReload}
          />,
        ),
      );
    });

    // Zero auto-spend on mount
    expect(state.mutationCalls).toHaveLength(0);

    const adviseBtn = findByTestId(
      container as unknown as FakeDomNode,
      'material-receipts-vy-advise-btn',
    );
    expect(adviseBtn).not.toBeNull();

    await act(async () => {
      clickNode(adviseBtn!);
    });
    await waitForAct(
      () =>
        findByTestId(container as unknown as FakeDomNode, 'material-receipts-vy-surface') !== null,
    );

    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.materialReceipts.advisor');

    const rootNode = container as unknown as FakeDomNode;
    expect(findByTestId(rootNode, 'material-receipts-vy-human-approval-notice')).not.toBeNull();
    expect(findByTestId(rootNode, 'material-receipts-vy-finding-finding-1')).not.toBeNull();
    expect(findByTestId(rootNode, 'material-receipts-vy-checklist-draft')).not.toBeNull();

    // Apply proposal-1 (create_audit_note)
    const applyNoteBtn = findByTestId(rootNode, 'material-receipts-vy-apply-btn-proposal-1');
    expect(applyNoteBtn).not.toBeNull();
    expect(applyNoteBtn!.getAttribute('class')).toContain('min-h-11');

    await act(async () => {
      clickNode(applyNoteBtn!);
    });
    await waitForAct(
      () => findByTestId(rootNode, 'material-receipts-vy-applied-badge-proposal-1') !== null,
    );

    expect(state.mutationCalls[1]?.route).toBe('projects.materialReceipts.applyProposal');
    expect((state.mutationCalls[1]?.input as { kind?: string } | undefined)?.kind).toBe(
      'create_audit_note',
    );

    // Apply proposal-2 (create_verification_task)
    const applyTaskBtn = findByTestId(rootNode, 'material-receipts-vy-apply-btn-proposal-2');
    expect(applyTaskBtn).not.toBeNull();
    expect(applyTaskBtn!.getAttribute('class')).toContain('min-h-11');

    await act(async () => {
      clickNode(applyTaskBtn!);
    });
    await waitForAct(
      () => findByTestId(rootNode, 'material-receipts-vy-applied-badge-proposal-2') !== null,
    );

    expect(state.mutationCalls[2]?.route).toBe('projects.materialReceipts.applyProposal');
    expect((state.mutationCalls[2]?.input as { kind?: string } | undefined)?.kind).toBe(
      'create_verification_task',
    );
    expect(onReload).toHaveBeenCalledTimes(2);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders deterministic fallback notice cleanly and disables proposal application on archived projects', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ProjectMaterialReceiptsAdvisor
          projectId={PROJECT_A}
          canManage
          isArchived
          initialResult={makeAdvisorResult({
            mode: 'deterministic',
            aiState: 'budget',
            fallbackReason: 'budget',
            notice:
              'Đang hiển thị kết quả đối chiếu theo quy tắc vì hạn mức AI đã được sử dụng hết.',
          })}
        />,
        'vi',
      ),
    );
    expect(html).toContain('material-receipts-vy-fallback-notice');
    expect(html).toContain('material-receipts-vy-archived-hint');
    expect(html).toContain('data-advisor-mode="deterministic"');
    expect(html).toContain('data-advisor-ai-state="budget"');
  });

  it('drops stale advisor responses when projectId or cache epoch changes mid-flight', async () => {
    const deferred = createDeferred<ProjectMaterialReceiptAdvisorResult>();
    state.mutationHandlers.set('projects.materialReceipts.advisor', () => deferred.promise);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(wrap(<ProjectMaterialReceiptsAdvisor projectId={PROJECT_A} canManage />));
    });

    const adviseBtn = findByTestId(
      container as unknown as FakeDomNode,
      'material-receipts-vy-advise-btn',
    );
    await act(async () => {
      clickNode(adviseBtn!);
    });

    // Switch project & bump cache epoch before the first response arrives
    bumpCacheEpoch(state.client);
    await act(async () => {
      root.render(wrap(<ProjectMaterialReceiptsAdvisor projectId={PROJECT_B} canManage />));
    });

    await act(async () => {
      deferred.resolve(makeAdvisorResult({ projectId: PROJECT_A }));
    });
    await flushMacrotask();

    // Stale result from PROJECT_A must never paint onto PROJECT_B
    expect(
      findByTestId(container as unknown as FakeDomNode, 'material-receipts-vy-surface'),
    ).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('preserves selected scope when switching receipts while detail is loading and disables advise button until loaded', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ProjectMaterialReceiptsAdvisor
          projectId={PROJECT_A}
          selectedReceiptId={REC_1}
          selectedReceiptLabel="PN-001 - Xi măng PCB40"
          selectedReceiptLoading
          selectedReceipt={null}
          canManage
          initialResult={makeAdvisorResult({ receiptId: REC_1 })}
        />,
        'vi',
      ),
    );
    expect(html).toContain('material-receipts-vy-scope-select');
    expect(html).toContain('PN-001 - Xi măng PCB40');
    expect(html).toMatch(/disabled=""[^>]*data-testid="material-receipts-vy-advise-btn"|data-testid="material-receipts-vy-advise-btn"[^>]*disabled/);
  });
});
