// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 38A Slice 3 (#12230):
// Metered @Vy (gm) Proof Feedback Consolidation & Change-List Proposal Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.proofVyAdvisor,
//     aiMeter.features.projects_proof_advisor, and commands.projects.proof.advisor_source;
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount (no RPC calls fired on initial render).
//   - Manager-gated visibility (canManage=false renders nothing).
//   - Explicit click invokes projects.proofs.advise, renders AI vs deterministic badge,
//     fallback notice, verified flags, consolidated clusters with #pinNo/page/tainted badges,
//     selectable follow-up task proposals requiring explicit confirmation before creating/linking
//     tasks (projects.proofs.pinLinkTask for single unlinked pin; projects.createTask +
//     projects.proofs.pinLinkTask for multi-pin proposals), onReload(), copyable client reply
//     draft, archived read-only guard, >= 44px (min-h-11) targets, and org/proof/project/epoch
//     staleness fences.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectProofAdvisorResult,
  ProjectProofDetail,
  ProjectProofPinItem,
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
    if (route === 'projects.proofs.applyProposal') {
      return Promise.resolve({
        taskId: '99999999-9999-4999-8999-999999999991',
        linkedPinIds: [],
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

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        disabled: Boolean(disabled),
        'aria-checked': String(Boolean(checked)),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectProofVyCard } = await import(
  '../src/components/projects/project-proof-vy-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const PROOF_A = '33333333-3333-4333-8333-333333333331';
const PROOF_B = '33333333-3333-4333-8333-333333333332';
const REV_1 = '44444444-4444-4444-8444-444444444441';
const PIN_1 = '55555555-5555-4555-8555-555555555551';
const PIN_2 = '55555555-5555-4555-8555-555555555552';
const PIN_3 = '55555555-5555-4555-8555-555555555553';

function makePin(
  id: string,
  pinNo: number,
  pageNo: number,
  overrides: Partial<ProjectProofPinItem> = {},
): ProjectProofPinItem {
  return {
    id,
    projectId: PROJECT_A,
    proofId: PROOF_A,
    revisionId: REV_1,
    pinNo,
    pageNo,
    xPct: '25.0000',
    yPct: '30.0000',
    body: `Gop y tai ghim #${pinNo}`,
    authorKind: 'client',
    authorName: 'Khach hang',
    status: 'open',
    resolvedBy: null,
    resolvedByName: null,
    resolvedAt: null,
    linkedTaskId: null,
    tainted: true,
    createdBy: null,
    createdAt: '2026-12-23T08:00:00.000Z',
    updatedAt: '2026-12-23T08:00:00.000Z',
    ...overrides,
  };
}

function makeProofDetail(
  overrides: {
    proofId?: string;
    projectId?: string;
    code?: string;
    status?: ProjectProofDetail['proof']['status'];
    pins?: ProjectProofPinItem[];
    canManage?: boolean;
  } = {},
): ProjectProofDetail {
  const proofId = overrides.proofId ?? PROOF_A;
  const projectId = overrides.projectId ?? PROJECT_A;
  const pins = overrides.pins ?? [
    makePin(PIN_1, 1, 1),
    makePin(PIN_2, 2, 1),
    makePin(PIN_3, 3, 2, { authorKind: 'member', tainted: false }),
  ];
  return {
    proof: {
      id: proofId,
      projectId,
      seqNo: 1,
      code: overrides.code ?? 'PRF-001',
      title: 'Layout trang chu Q1',
      description: 'Thiet ke desktop va mobile',
      deliverableKind: 'design',
      status: overrides.status ?? 'in_review',
      portalVisible: true,
      currentRevisionNo: 1,
      decision: null,
      decisionRevisionId: null,
      decisionNote: null,
      decidedVia: null,
      decidedByUserId: null,
      decidedByName: null,
      decidedAt: null,
      tainted: true,
      archivedAt: overrides.status === 'archived' ? '2026-12-23T09:00:00.000Z' : null,
      createdBy: null,
      createdByName: null,
      createdAt: '2026-12-22T08:00:00.000Z',
      updatedAt: '2026-12-23T08:00:00.000Z',
      revisionCount: 1,
      openPinCount: pins.filter((p) => p.status === 'open').length,
      totalPinCount: pins.length,
      latestRevisionId: REV_1,
      latestFilename: 'homepage-v1.pdf',
      latestContentType: 'application/pdf',
    },
    revisions: [
      {
        id: REV_1,
        projectId,
        proofId,
        revisionNo: 1,
        filename: 'homepage-v1.pdf',
        contentType: 'application/pdf',
        sizeBytes: 2048,
        sha256: 'a'.repeat(64),
        pageCount: 2,
        notes: 'Ban gui khach dot 1',
        uploadedBy: null,
        uploadedByName: null,
        createdAt: '2026-12-22T08:00:00.000Z',
      },
    ],
    pins,
    canManage: overrides.canManage ?? true,
  };
}

function makeAdvisorResult(
  overrides: Partial<ProjectProofAdvisorResult> = {},
): ProjectProofAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Bo nhan dien thuong hieu Q1',
    proofId: PROOF_A,
    proofCode: 'PRF-001',
    proofTitle: 'Layout trang chu Q1',
    asOfDate: '2026-12-23',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.proof_advisor',
    summary: 'Bản duyệt PRF-001 (v1) có 3 ghim đang mở tại trang 1 và trang 2.',
    stats: {
      revisionCount: 1,
      totalPinCount: 3,
      openPinCount: 3,
      resolvedPinCount: 0,
      clientTaintedPinCount: 2,
      unlinkedOpenPinCount: 3,
      linkedTaskCount: 0,
    },
    clusters: [
      {
        id: 'cluster-1',
        title: 'Chỉnh sửa bố cục trang 1',
        summary: 'Gom ghim #1 và #2 từ khách hàng về cỡ chữ và căn lề.',
        changeKind: 'minor_fix',
        priority: 'medium',
        pageNos: [1],
        pinIds: [PIN_1, PIN_2],
        pinNos: [1, 2],
        openPinCount: 2,
        resolvedPinCount: 0,
        hasTaintedClientPin: true,
      },
      {
        id: 'cluster-2',
        title: 'Bổ sung phạm vi trang 2',
        summary: 'Ghim #3 đề xuất thêm phần đặt lịch mới.',
        changeKind: 'scope_change',
        priority: 'high',
        pageNos: [2],
        pinIds: [PIN_3],
        pinNos: [3],
        openPinCount: 1,
        resolvedPinCount: 0,
        hasTaintedClientPin: false,
      },
    ],
    taskProposals: [
      {
        id: 'proposal-1',
        title: 'Cập nhật bố cục trang 1 cho PRF-001 (#1, #2)',
        description: 'Gom chỉnh sửa ghim #1 và #2 trên trang 1.',
        changeKind: 'minor_fix',
        priority: 'medium',
        pinIds: [PIN_1, PIN_2],
        pinNos: [1, 2],
        unlinkedPinIds: [PIN_1, PIN_2],
        pageNos: [1],
        hasTaintedClientPin: true,
        rationale: '2 ghim từ khách hàng trên cùng trang 1 chưa gắn công việc.',
      },
      {
        id: 'proposal-2',
        title: 'Đánh giá yêu cầu bổ sung trang 2 (#3)',
        description: 'Kiểm tra ghim #3 thuộc phạm vi phát sinh.',
        changeKind: 'scope_change',
        priority: 'high',
        pinIds: [PIN_3],
        pinNos: [3],
        unlinkedPinIds: [PIN_3],
        pageNos: [2],
        hasTaintedClientPin: false,
        rationale: 'Ghim #3 chưa liên kết công việc theo dõi.',
      },
    ],
    clientReplyDraft:
      'Cảm ơn Quý khách đã góp ý cho bản duyệt PRF-001 (v1). Nhóm đã tổng hợp 3 ghim mở và sẽ cập nhật phiên bản tiếp theo.',
    verifiedFlagCodes: [
      'OPEN_PINS_PENDING',
      'CLIENT_TAINTED_FEEDBACK',
      'UNLINKED_OPEN_PINS',
      'SCOPE_CHANGE_SIGNAL',
    ],
    highlights: [
      'Trang 1 có 2 ghim từ khách hàng chưa liên kết công việc.',
      'Ghim #3 trên trang 2 có dấu hiệu phát sinh phạm vi.',
    ],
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

function collectText(node: FakeDomNode): string {
  return node.textContent;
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

describe('ProjectProofVyCard (#12230, Wave 38A Slice 3)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('maintains deep VI/EN i18n parity with {gm} placeholder, zero forbidden wording, and zero em/en dashes', () => {
    const viEntries = flattenStrings(viMessages.projects.proofVyAdvisor);
    const enEntries = flattenStrings(en.projects.proofVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const allStrings: Array<[string, string]> = [
      ...viEntries.map(([k, v]): [string, string] => [`vi.${k}`, v]),
      ...enEntries.map(([k, v]): [string, string] => [`en.${k}`, v]),
      ['aiMeter.vi', viMessages.aiMeter.features.projects_proof_advisor],
      ['aiMeter.en', en.aiMeter.features.projects_proof_advisor],
      ['cmd.vi', viMessages.commands.projects.proof.advisor_source],
      ['cmd.en', en.commands.projects.proof.advisor_source],
      ['cmdApply.vi', viMessages.commands.projects.proof.apply_proposal],
      ['cmdApply.en', en.commands.projects.proof.apply_proposal],
    ];

    for (const [key, val] of allStrings) {
      expect(val.trim().length, key).toBeGreaterThan(0);
      expect(val, `${key} em/en dash`).not.toMatch(/[\u2013\u2014]/);
      expect(val, `${key} hardcoded Vy`).not.toMatch(/\bVy\b/);
      expect(val, `${key} Hỏi/Ask prefix`).not.toMatch(/Hỏi\s+\{?gm\}?|Ask\s+\{?gm\}?/i);
      expect(val, `${key} forbidden role`).not.toMatch(/assistant|trợ lý/i);
    }

    expect(viMessages.aiMeter.features.projects_proof_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_proof_advisor).toContain('{gm}');
    expect(viMessages.projects.proofVyAdvisor.title).toContain('{gm}');
    expect(en.projects.proofVyAdvisor.title).toContain('{gm}');
  });

  it('renders nothing when canManage is false, and renders idle state with zero auto-spend and >=44px targets via SSR', () => {
    const renderHtml = (el: ReactElement) =>
      renderToStaticMarkup(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {el}
          </IntlProvider>
        </QueryClientProvider>,
      );

    expect(
      renderHtml(
        <ProjectProofVyCard
          projectId={PROJECT_A}
          proof={makeProofDetail()}
          canManage={false}
        />,
      ),
    ).toBe('');

    const idleHtml = renderHtml(
      <ProjectProofVyCard projectId={PROJECT_A} proof={makeProofDetail()} />,
    );
    expect(idleHtml).toContain('data-testid="project-proof-vy-card"');
    expect(idleHtml).toContain('data-testid="proof-vy-idle-hint"');
    expect(idleHtml).toContain('min-h-11');
    expect(state.mutationCalls).toEqual([]);

    const resultHtml = renderHtml(
      <ProjectProofVyCard
        projectId={PROJECT_A}
        proof={makeProofDetail()}
        initialResult={makeAdvisorResult({
          mode: 'deterministic',
          aiState: 'off',
          fallbackReason: 'off',
          notice: 'Đang hiển thị kết quả tổng hợp theo quy tắc vì tính năng AI đang tắt.',
        })}
      />,
    );
    expect(resultHtml).toContain('PRF-001');
    expect(resultHtml).toContain('data-testid="proof-vy-fallback-notice"');
    expect(resultHtml).toContain('data-testid="proof-vy-cluster-tainted-cluster-1"');
    expect(resultHtml).toContain('#1');
    expect(resultHtml).toContain('#2');
    expect(resultHtml).toContain('#3');

    // Archived proof hides apply-selected button and shows read-only hint
    const archivedHtml = renderHtml(
      <ProjectProofVyCard
        projectId={PROJECT_A}
        proof={makeProofDetail({ status: 'archived' })}
        initialResult={makeAdvisorResult()}
      />,
    );
    expect(archivedHtml).not.toContain('data-testid="proof-vy-apply-selected-btn"');
  });

  it('executes advise only on click, enforces explicit confirmation for single/multi-pin task proposals, copies reply draft, and fences org/proof/project/epoch staleness', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const copiedTexts: string[] = [];
    let reloadCount = 0;

    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      const deferred1 = createDeferred<ProjectProofAdvisorResult>();
      state.mutationHandlers.set('projects.proofs.advise', () => deferred1.promise);

      const renderCard = async (props: { projectId: string; proof: ProjectProofDetail }) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                <ProjectProofVyCard
                  projectId={props.projectId}
                  proof={props.proof}
                  onReload={() => {
                    reloadCount += 1;
                  }}
                />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      };

      const proofA = makeProofDetail();
      await renderCard({ projectId: PROJECT_A, proof: proofA });
      // Zero auto-spend on mount
      expect(state.mutationCalls).toHaveLength(0);

      // Click advise trigger
      const adviseBtn = findByTestId(container, 'proof-vy-advise-btn');
      expect(adviseBtn).not.toBeNull();
      await act(async () => {
        clickNode(adviseBtn!);
      });
      await waitForAct(() => state.mutationCalls.length === 1);
      expect(state.mutationCalls[0]?.route).toBe('projects.proofs.advise');
      expect(state.mutationCalls[0]?.input).toEqual({
        projectId: PROJECT_A,
        proofId: PROOF_A,
        locale: 'vi',
      });

      // Resolve result
      deferred1.resolve(makeAdvisorResult());
      await waitForAct(() => findByTestId(container, 'proof-vy-mode-badge') !== null);

      expect(findByTestId(container, 'proof-vy-cluster-cluster-1')).not.toBeNull();
      expect(findByTestId(container, 'proof-vy-cluster-tainted-cluster-1')).not.toBeNull();
      expect(collectText(container)).toContain('#1');
      expect(collectText(container)).toContain('#3');

      // Clicking "Create selected tasks" opens confirmation box first (zero writes yet!)
      const applyTrigger = findByTestId(container, 'proof-vy-apply-selected-btn');
      expect(applyTrigger).not.toBeNull();
      await act(async () => {
        clickNode(applyTrigger!);
      });
      await waitForAct(() => findByTestId(container, 'proof-vy-confirm-apply-box') !== null);
      expect(state.mutationCalls).toHaveLength(1);

      // Confirm applies both proposals atomically via projects.proofs.applyProposal:
      // First attempt fails on proposal-2 mid-batch -> proposal-1 stays marked applied & triggers reload;
      // retry sends ONLY proposal-2 with the exact same stable idempotencyKey!
      let proposal2Attempts = 0;
      const proposal2Keys: string[] = [];
      state.mutationHandlers.set('projects.proofs.applyProposal', async (rawInput) => {
        const inp = rawInput as { pinIds: string[]; idempotencyKey: string };
        if (inp.pinIds.includes(PIN_3)) {
          proposal2Attempts += 1;
          proposal2Keys.push(inp.idempotencyKey);
          if (proposal2Attempts === 1) {
            throw new Error('TEMPORARY_NETWORK_ERROR');
          }
        }
        return {
          taskId: '99999999-9999-4999-8999-999999999991',
          linkedPinIds: inp.pinIds,
          tainted: true,
        };
      });

      const confirmBtn = findByTestId(container, 'proof-vy-confirm-apply-btn');
      expect(confirmBtn).not.toBeNull();
      await act(async () => {
        clickNode(confirmBtn!);
      });
      await waitForAct(
        () =>
          findByTestId(container, 'proof-vy-proposal-applied-proposal-1') !== null &&
          collectText(container).includes('TEMPORARY_NETWORK_ERROR'),
      );
      expect(findByTestId(container, 'proof-vy-proposal-applied-proposal-2')).toBeNull();
      expect(reloadCount).toBe(1);

      // Retry remaining proposal-2 only (proposal-1 must NOT be re-submitted)
      const retryApplyTrigger = findByTestId(container, 'proof-vy-apply-selected-btn');
      expect(retryApplyTrigger).not.toBeNull();
      await act(async () => {
        clickNode(retryApplyTrigger!);
      });
      await waitForAct(() => findByTestId(container, 'proof-vy-confirm-apply-btn') !== null);
      const retryConfirmBtn = findByTestId(container, 'proof-vy-confirm-apply-btn');
      await act(async () => {
        clickNode(retryConfirmBtn!);
      });
      await waitForAct(
        () => findByTestId(container, 'proof-vy-proposal-applied-proposal-2') !== null,
      );

      const writeCalls = state.mutationCalls.slice(1);
      expect(writeCalls.map((c) => c.route)).toEqual([
        'projects.proofs.applyProposal',
        'projects.proofs.applyProposal',
        'projects.proofs.applyProposal',
      ]);
      expect(writeCalls[0]?.input).toMatchObject({
        projectId: PROJECT_A,
        proofId: PROOF_A,
        title: 'Cập nhật bố cục trang 1 cho PRF-001 (#1, #2)',
        priority: 'medium',
        pinIds: [PIN_1, PIN_2],
      });
      expect(writeCalls[2]?.input).toMatchObject({
        projectId: PROJECT_A,
        proofId: PROOF_A,
        title: 'Đánh giá yêu cầu bổ sung trang 2 (#3)',
        priority: 'high',
        pinIds: [PIN_3],
      });
      // Stable idempotency key reused on retry of proposal-2
      expect(proposal2Keys).toHaveLength(2);
      expect(proposal2Keys[0]).toBe(proposal2Keys[1]);
      expect(reloadCount).toBe(2);

      // Copy client reply draft -> writes to clipboard (zero auto-send)
      const copyBtn = findByTestId(container, 'proof-vy-copy-reply-btn');
      expect(copyBtn).not.toBeNull();
      await act(async () => {
        clickNode(copyBtn!);
      });
      await waitForAct(() => copiedTexts.length === 1);
      expect(copiedTexts[0]).toContain('PRF-001');

      // Staleness fence: switch proofId while advise is in flight -> old response discarded
      const deferredStale = createDeferred<ProjectProofAdvisorResult>();
      state.mutationHandlers.set('projects.proofs.advise', () => deferredStale.promise);
      const refreshBtn = findByTestId(container, 'proof-vy-advise-btn');
      await act(async () => {
        clickNode(refreshBtn!);
      });
      await renderCard({
        projectId: PROJECT_A,
        proof: makeProofDetail({ proofId: PROOF_B, code: 'PRF-002' }),
      });
      deferredStale.resolve(
        makeAdvisorResult({ proofCode: 'PRF-STALE', summary: 'STALE_PROOF_SUMMARY' }),
      );
      await flushMacrotask();
      expect(collectText(container)).not.toContain('STALE_PROOF_SUMMARY');

      // Staleness fence: org switch + cache-epoch bump discards in-flight response
      const deferredOrg = createDeferred<ProjectProofAdvisorResult>();
      state.mutationHandlers.set('projects.proofs.advise', () => deferredOrg.promise);
      const triggerB = findByTestId(container, 'proof-vy-advise-btn');
      await act(async () => {
        clickNode(triggerB!);
      });
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      deferredOrg.resolve(
        makeAdvisorResult({ proofCode: 'PRF-OTHER-ORG', summary: 'OTHER_ORG_SUMMARY' }),
      );
      await flushMacrotask();
      expect(collectText(container)).not.toContain('OTHER_ORG_SUMMARY');

      // Switch projectId resets card to idle state
      await renderCard({
        projectId: PROJECT_B,
        proof: makeProofDetail({ projectId: PROJECT_B, proofId: PROOF_B, code: 'PRF-002' }),
      });
      expect(findByTestId(container, 'proof-vy-idle-hint')).not.toBeNull();

      await act(async () => {
        root.unmount();
      });
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as unknown as Record<string, unknown>).navigator;
      }
    }
  });

  it('disables already-linked proposals and excludes them so valid proposals in the same list apply cleanly', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const linkedTaskId = '99999999-9999-4999-8999-999999999999';
    const proofWithLinkedFirst = makeProofDetail({
      pins: [
        makePin(PIN_1, 1, 1, { linkedTaskId }),
        makePin(PIN_2, 2, 1, { status: 'resolved', linkedTaskId: null }),
        makePin(PIN_3, 3, 2, { authorKind: 'member', tainted: false, linkedTaskId: null }),
      ],
    });
    const resultWithLinkedFirst = makeAdvisorResult({
      taskProposals: [
        {
          ...makeAdvisorResult().taskProposals[0]!,
          id: 'proposal-linked',
          pinIds: [PIN_1],
          pinNos: [1],
          unlinkedPinIds: [],
        },
        {
          ...makeAdvisorResult().taskProposals[1]!,
          id: 'proposal-valid',
          // Includes PIN_2 which was resolved after advice loaded; only live open PIN_3 should be submitted
          pinIds: [PIN_2, PIN_3],
          pinNos: [2, 3],
          unlinkedPinIds: [PIN_2, PIN_3],
        },
      ],
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectProofVyCard
              projectId={PROJECT_A}
              proof={proofWithLinkedFirst}
              initialResult={resultWithLinkedFirst}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const linkedCheckbox = findByTestId(container, 'proof-vy-proposal-checkbox-proposal-linked');
    const validCheckbox = findByTestId(container, 'proof-vy-proposal-checkbox-proposal-valid');
    expect(linkedCheckbox).not.toBeNull();
    expect(validCheckbox).not.toBeNull();
    expect(linkedCheckbox?.disabled).toBe(true);
    expect(linkedCheckbox?.getAttribute('aria-checked')).toBe('false');
    expect(validCheckbox?.disabled).toBe(false);
    expect(validCheckbox?.getAttribute('aria-checked')).toBe('true');

    // Attempt to toggle disabled linked proposal has no effect
    await act(async () => {
      clickNode(linkedCheckbox!);
    });
    expect(linkedCheckbox?.getAttribute('aria-checked')).toBe('false');

    // Applying submits ONLY the valid unlinked proposal
    const applyBtn = findByTestId(container, 'proof-vy-apply-selected-btn');
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn!);
    });
    await waitForAct(() => findByTestId(container, 'proof-vy-confirm-apply-btn') !== null);
    await act(async () => {
      clickNode(findByTestId(container, 'proof-vy-confirm-apply-btn')!);
    });
    await waitForAct(
      () => findByTestId(container, 'proof-vy-proposal-applied-proposal-valid') !== null,
    );

    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.proofs.applyProposal');
    expect(state.mutationCalls[0]?.input).toMatchObject({
      pinIds: [PIN_3],
    });

    await act(async () => {
      root.unmount();
    });
  });
});
