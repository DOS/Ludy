// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM & unit tests for Wave 34A Slice 3 (#10710):
// - ProjectEsignVyBar inside ProjectChangeOrderEsignDialog (addendum_clauses) & ProjectHandoverEsignDialog (handover_clauses):
//   zero RPC calls on mount, explicit click triggers projects.esignHandoff.vyDraft, tainted badge displayed,
//   textarea never auto-filled until manager clicks Insert into draft.
// - ProjectEsignVyBar unsigned_followup mode: stats badges, editable subject/body, copy-only clipboard action
//   with zero outbound email/chat/sign RPCs; mounted on pending CO rows, hidden for Sign-off / private / non-manager.
// - VI/EN i18n parity for projects.esignVy & aiMeter.features.projects_esign_handoff_draft:
//   zero literal coworker names, zero "trợ lý"/"assistant", zero em/en dashes, zero English "My ".
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectChangeOrderEsignStatusResult,
  ProjectChangeOrderItem,
  ProjectChangeOrderListResult,
  ProjectEsignHandoffAiState,
  ProjectEsignHandoffVyDraftResult,
  ProjectHandoverPack,
  ProjectHandoverPackEsignStatusResult,
  ProjectHandoverPackListResult,
  ProjectPortalLinkListResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  deployedModules: ['projects', 'notes', 'sign'] as string[],
  orgApps: [
    { id: 'projects', effective: true },
    { id: 'sign', effective: true },
  ] as Array<{ id: string; effective: boolean }>,
  vyDraftCalls: [] as Array<Record<string, unknown>>,
  vyDraftResponse: null as ProjectEsignHandoffVyDraftResult | null,
  outboundRpcCalls: 0,
  listResult: null as ProjectChangeOrderListResult | null,
  coEsignStatusResult: null as ProjectChangeOrderEsignStatusResult | null,
  handoverListResult: null as ProjectHandoverPackListResult | null,
  handoverEsignStatusResult: null as ProjectHandoverPackEsignStatusResult | null,
  portalLinkListResult: {
    projectId: '0190c4a1-0000-7000-8000-000000000100',
    canWrite: true,
    canManage: true,
    links: [],
  } as ProjectPortalLinkListResult,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcControls.deployedModules }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.test',
  apiUrl: (path: string) => `https://api.ludy.test${path}`,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => rpcControls.deployedModules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@tanstack/react-router');
  return {
    ...actual,
    useNavigate: () => () => Promise.resolve(),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) => {
      let href = typeof to === 'string' ? to : '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, v);
        }
      }
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const makeClientProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        return makeClientProxy([...path, prop]);
      },
      apply(_target, _thisArg, argArray: unknown[]) {
        const fullPath = path.join('.');
        if (fullPath === 'projects.esignHandoff.vyDraft') {
          const input = (argArray[0] ?? {}) as Record<string, unknown>;
          rpcControls.vyDraftCalls.push(input);
          if (rpcControls.vyDraftResponse) {
            return Promise.resolve(rpcControls.vyDraftResponse);
          }
          return Promise.resolve({
            projectId: String(input.projectId ?? '0190c4a1-0000-7000-8000-000000000100'),
            mode: (input.mode as ProjectEsignHandoffVyDraftResult['mode']) ?? 'addendum_clauses',
            locale: (input.locale as 'vi' | 'en') ?? 'vi',
            clauses: [
              '1. Điều khoản phụ lục CO-001 điều chỉnh tăng 15.000.000 VND và 5 ngày tiến độ.',
              '2. Các nội dung khác của hợp đồng gốc vẫn giữ nguyên hiệu lực.',
            ],
            summary: 'Bản nháp điều khoản phụ lục CO-001.',
            subject: null,
            body: null,
            followupStats: null,
            source: 'ai',
            aiState: 'used',
            tainted: true,
            humanApprovalRequired: true,
          } satisfies ProjectEsignHandoffVyDraftResult);
        }
        if (
          fullPath.startsWith('email.') ||
          fullPath.startsWith('conversations.') ||
          fullPath.startsWith('sign.')
        ) {
          rpcControls.outboundRpcCalls += 1;
        }
        return Promise.resolve({});
      },
    });

  const makeOrpcProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input, ...rest }: { input?: unknown; [k: string]: unknown } = {}) => ({
            ...rest,
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => {
              const fullPath = path.join('.');
              if (fullPath === 'projects.changeOrders.list' && rpcControls.listResult) {
                return rpcControls.listResult;
              }
              if (fullPath === 'projects.changeOrders.esignStatus') {
                return (
                  rpcControls.coEsignStatusResult ?? {
                    projectId: '0190c4a1-0000-7000-8000-000000000100',
                    signActive: true,
                    items: [],
                  }
                );
              }
              if (fullPath === 'projects.handoverPack.list') {
                return (
                  rpcControls.handoverListResult ?? {
                    projectId: '0190c4a1-0000-7000-8000-000000000100',
                    canManage: true,
                    packs: [],
                  }
                );
              }
              if (fullPath === 'projects.handoverPack.esignStatus') {
                return rpcControls.handoverEsignStatusResult;
              }
              if (fullPath === 'projects.portal.linkList') {
                return rpcControls.portalLinkListResult;
              }
              if (fullPath === 'org.apps') {
                return { apps: rpcControls.orgApps };
              }
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async () => ({}),
          });
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeOrpcProxy([...path, prop]);
      },
    });

  const clientInstance = makeClientProxy([]);
  return {
    orpc: makeOrpcProxy([]),
    client: clientInstance,
    clientForOrg: () => clientInstance,
    queryClient: rpcControls.queryClient,
    getCurrentOrg: () => rpcControls.currentOrg,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrapEl =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, variant: _v, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-dialog': 'open' }, children),
    DialogContent: wrapEl('div'),
    DialogHeader: wrapEl('div'),
    DialogFooter: wrapEl('div'),
    DialogTitle: wrapEl('h2'),
    DialogDescription: wrapEl('p'),
    DialogTrigger: wrapEl('div'),
    DialogClose: wrapEl('div'),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectChangeOrderEsignDialog,
  ProjectHandoverEsignDialog,
} = await import('../src/components/projects/project-esign-handoff-dialogs.tsx');
const {
  PROJECT_ESIGN_DIALOG_NOTE_MAX,
  ProjectEsignVyBar,
  formatEsignFollowupForClipboard,
  mergeInsertedClausesNote,
  resolveEsignVyFallbackNoticeKey,
} = await import('../src/components/projects/project-esign-vy-bar.tsx');
const { ProjectChangeOrdersPanel } = await import(
  '../src/components/projects/project-change-orders-panel.tsx'
);

const PROJECT_ID = '0190c4a1-0000-7000-8000-000000000100';
const CO_ID_1 = '0190c4a1-0000-7000-8000-000000000201';
const PACK_ID_1 = '0190c4a1-0000-7000-8000-000000000301';
const ENV_ID_1 = '0190c4a1-0000-7000-8000-000000000401';

function makeChangeOrderItem(over: Partial<ProjectChangeOrderItem> = {}): ProjectChangeOrderItem {
  return {
    id: CO_ID_1,
    projectId: PROJECT_ID,
    seqNo: 1,
    code: 'CO-001',
    title: 'Bổ sung thanh toán trả góp',
    description: 'Kết nối cổng thanh toán trả góp.',
    amountDelta: '15000000.00',
    currency: 'VND',
    hoursDeltaMinutes: 1200,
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
    createdBy: '0190c4a1-0000-7000-8000-000000000901',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    ...over,
  };
}

function makeListResult(items: ProjectChangeOrderItem[], moneyVisible = true): ProjectChangeOrderListResult {
  return {
    items,
    totals: {
      totalCount: items.length,
      draftCount: items.filter((i) => i.status === 'draft').length,
      sentCount: items.filter((i) => i.status === 'sent').length,
      approvedCount: items.filter((i) => i.status === 'approved').length,
      declinedCount: items.filter((i) => i.status === 'declined').length,
      appliedCount: items.filter((i) => i.status === 'applied').length,
      cancelledCount: items.filter((i) => i.status === 'cancelled').length,
      pendingAmountDelta: moneyVisible ? '15000000.00' : null,
      approvedAmountDelta: moneyVisible ? '0.00' : null,
      appliedAmountDelta: moneyVisible ? '0.00' : null,
      netApprovedAmountDelta: moneyVisible ? '0.00' : null,
      appliedHoursDeltaMinutes: 0,
      appliedScheduleDeltaDays: 0,
    },
    currency: 'VND',
    moneyVisible,
  };
}

function makeHandoverPack(over: Partial<ProjectHandoverPack> = {}): ProjectHandoverPack {
  return {
    id: PACK_ID_1,
    projectId: PROJECT_ID,
    kind: 'completion',
    status: 'draft',
    snapshot: {
      generatedAt: '2026-12-19T06:00:00.000Z',
      kind: 'completion',
      project: {
        id: PROJECT_ID,
        name: 'Website Thương Mại Minh Anh',
        status: 'active',
        billingMode: 'fixed_fee',
        startOn: '2026-10-01',
        targetOn: '2026-12-20',
      },
      hours: {
        totalLoggedHours: '120.00',
        billableHours: '110.00',
        nonBillableHours: '10.00',
        budgetHours: '120.00',
        hoursRemaining: '0.00',
        hoursUtilizationPct: '100.0',
      },
      budget: {
        currency: 'VND',
        budgetAmount: '80000000.00',
        spentBillableAmount: '60000000.00',
        invoicedAmount: '40000000.00',
        remainingBudgetAmount: '20000000.00',
      },
      retainer: null,
      milestones: [
        {
          id: '0190c4a1-0000-7000-8000-000000000801',
          name: 'Thiết kế giao diện',
          status: 'completed',
          dueOn: '2026-11-01',
          taskCount: 4,
          doneTaskCount: 4,
          acceptedAt: '2026-11-01T00:00:00.000Z',
          acceptanceCertificateCode: 'CERT-MS-1',
          acceptanceEnvelopeId: null,
        },
      ],
      portal: {
        activeLinkId: null,
        activeLinkLabel: null,
        deliverableCount: 1,
        approvalRequiredCount: 1,
        approvedDeliverableCount: 1,
        changesRequestedCount: 0,
        deliverables: [
          {
            portalTaskId: '0190c4a1-0000-7000-8000-000000000701',
            taskId: '0190c4a1-0000-7000-8000-000000000702',
            title: 'Mã nguồn website',
            taskStatus: 'done',
            approvalRequired: true,
            latestVerdict: 'approved',
          },
        ],
      },
      internalMargin: null,
      esign: null,
    },
    clientSummaryMd: 'Bàn giao toàn bộ hạng mục cốt lõi.',
    retroWhatWentWell: '',
    retroWhatToImprove: '',
    retroActionItems: [],
    savedWikiNoteId: null,
    portalUpdateId: null,
    approvedBy: null,
    approvedByName: null,
    approvedAt: null,
    createdBy: '0190c4a1-0000-7000-8000-000000000901',
    createdByName: 'Minh Nguyen',
    createdAt: '2026-12-19T06:00:00.000Z',
    updatedAt: '2026-12-19T06:00:00.000Z',
    ...over,
  };
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi'): ReactNode {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`) as FakeDomNode | null;
}

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    await flushAsync();
  });
}

const domHarness = createScopedDomHarness();

async function mountInDom(node: ReactNode): Promise<FakeDomNode> {
  const body = domHarness.installScopedDom();
  (globalThis.document as unknown as Record<string, unknown>).oninput = null;
  (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
  body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);
  domHarness.setMountedRoot(root);
  await act(async () => {
    root.render(node);
    await flushAsync();
  });
  return container;
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
  rpcControls.queryClient.clear();
  rpcControls.currentOrg = 'demo-org';
  rpcControls.vyDraftCalls = [];
  rpcControls.vyDraftResponse = null;
  rpcControls.outboundRpcCalls = 0;
  rpcControls.listResult = null;
  rpcControls.coEsignStatusResult = null;
  rpcControls.handoverListResult = null;
  rpcControls.handoverEsignStatusResult = null;
  vi.clearAllMocks();
});

describe('Wave 34A Slice 3 UI: Metered @Vy eSign Handoff Drafter (#10710)', () => {
  it('maps every aiState to the right fallback notice key and formats clipboard text cleanly', () => {
    const states: ProjectEsignHandoffAiState[] = [
      'used',
      'empty',
      'forbidden',
      'off',
      'paused',
      'budget',
      'busy',
      'refused',
      'failed',
    ];
    expect(resolveEsignVyFallbackNoticeKey('used')).toBeNull();
    for (const s of states.filter((st) => st !== 'used')) {
      expect(resolveEsignVyFallbackNoticeKey(s)).toBeTruthy();
    }
    expect(formatEsignFollowupForClipboard('Subject', 'CO-001', 'Please review.')).toBe(
      'Subject: CO-001\n\nPlease review.',
    );
    expect(formatEsignFollowupForClipboard('Subject', '', 'Body only')).toBe('Body only');
    expect(PROJECT_ESIGN_DIALOG_NOTE_MAX).toBe(2000);
    // Preserves existing non-empty note and appends whole clauses without mid-sentence truncation
    expect(mergeInsertedClausesNote('Existing payment term.', '1. Clause A\n2. Clause B')).toBe(
      'Existing payment term.\n1. Clause A\n2. Clause B',
    );
    const longExisting = 'A'.repeat(1985);
    const merged = mergeInsertedClausesNote(longExisting, '1. Short\n2. This clause would exceed 2000 chars');
    expect(merged).toBe(`${longExisting}\n1. Short`);
    expect(merged.length).toBeLessThanOrEqual(PROJECT_ESIGN_DIALOG_NOTE_MAX);
  });

  it('mounts addendum_clauses Vy bar in ProjectChangeOrderEsignDialog with explicit insert gate and zero auto-fill', async () => {
    const container = await mountInDom(
      wrap(
        <ProjectChangeOrderEsignDialog
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{ id: PROJECT_ID, name: 'Website Minh Anh', status: 'active', visibility: 'org' }}
          changeOrder={makeChangeOrderItem()}
          projectCurrency="VND"
        />,
        'vi',
      ),
    );

    // Zero RPC calls on mount
    expect(rpcControls.vyDraftCalls).toHaveLength(0);
    const legalInput = findByTestId(container, 'co-esign-legal-note-input');
    expect(legalInput).not.toBeNull();
    expect(String((legalInput as unknown as { value?: string }).value ?? '')).toBe('');

    // Explicit click triggers Vy draft
    await clickNode(findByTestId(container, 'co-esign-vy-trigger'));
    expect(rpcControls.vyDraftCalls).toHaveLength(1);
    expect(rpcControls.vyDraftCalls[0]?.mode).toBe('addendum_clauses');
    expect(rpcControls.vyDraftCalls[0]?.changeOrderId).toBe(CO_ID_1);

    // Proposal surface & tainted review badge rendered, textarea STILL empty before explicit insert
    expect(findByTestId(container, 'co-esign-vy-surface')).not.toBeNull();
    expect(findByTestId(container, 'co-esign-vy-tainted-badge')).not.toBeNull();
    expect(String((findByTestId(container, 'co-esign-legal-note-input') as unknown as { value?: string }).value ?? '')).toBe('');

    // Clicking explicit Insert populates textarea
    await clickNode(findByTestId(container, 'co-esign-vy-insert'));
    const updatedValue = String(
      (findByTestId(container, 'co-esign-legal-note-input') as unknown as { value?: string }).value ?? '',
    );
    expect(updatedValue).toContain('CO-001');
  });

  it('mounts handover_clauses Vy bar in ProjectHandoverEsignDialog with explicit insert gate', async () => {
    rpcControls.vyDraftResponse = {
      projectId: PROJECT_ID,
      mode: 'handover_clauses',
      locale: 'en',
      clauses: [
        '1. All agreed milestones and deliverables are handed over for client acceptance.',
        '2. Standard defect remediation applies for reported defects within scope.',
      ],
      summary: 'Client-safe handover clauses.',
      subject: null,
      body: null,
      followupStats: null,
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'ai_off',
      tainted: true,
      humanApprovalRequired: true,
    };

    const container = await mountInDom(
      wrap(
        <ProjectHandoverEsignDialog
          open={true}
          onOpenChange={() => undefined}
          slug="demo-org"
          project={{ id: PROJECT_ID, name: 'Website Minh Anh', status: 'active', visibility: 'org' }}
          pack={makeHandoverPack()}
        />,
        'en',
      ),
    );

    expect(rpcControls.vyDraftCalls).toHaveLength(0);
    await clickNode(findByTestId(container, 'handover-esign-vy-trigger'));
    expect(rpcControls.vyDraftCalls).toHaveLength(1);
    expect(rpcControls.vyDraftCalls[0]?.mode).toBe('handover_clauses');
    expect(rpcControls.vyDraftCalls[0]?.packId).toBe(PACK_ID_1);
    expect(findByTestId(container, 'handover-esign-vy-fallback-notice')).not.toBeNull();

    // Still empty until explicit insert
    expect(
      String((findByTestId(container, 'handover-esign-warranty-note-input') as unknown as { value?: string }).value ?? ''),
    ).toBe('');
    await clickNode(findByTestId(container, 'handover-esign-vy-insert'));
    expect(
      String((findByTestId(container, 'handover-esign-warranty-note-input') as unknown as { value?: string }).value ?? ''),
    ).toContain('All agreed milestones');
  });

  it('copies unsigned_followup draft to clipboard with zero outbound RPCs', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);

    rpcControls.vyDraftResponse = {
      projectId: PROJECT_ID,
      mode: 'unsigned_followup',
      locale: 'en',
      clauses: [],
      summary: null,
      subject: 'Reminder: Sign CO-001 for Website Minh Anh',
      body: 'Hello, CO-001 has been awaiting 1 pending signature for 4 days.',
      followupStats: {
        envelopeStatus: 'sent',
        daysWaiting: 4,
        pendingSignerCount: 1,
        signedCount: 0,
        totalSigners: 1,
        expiresOn: '2026-12-27',
      },
      source: 'ai',
      aiState: 'used',
      tainted: true,
      humanApprovalRequired: true,
    };

    const container = await mountInDom(
      wrap(
        <ProjectEsignVyBar
          mode="unsigned_followup"
          slug="demo-org"
          projectId={PROJECT_ID}
          changeOrderId={CO_ID_1}
          envelopeId={ENV_ID_1}
          testIdPrefix="followup-test"
        />,
        'en',
      ),
    );
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    try {
      await clickNode(findByTestId(container, 'followup-test-trigger'));
      const statsEl = findByTestId(container, 'followup-test-followup-stats');
      expect(statsEl).not.toBeNull();
      expect(statsEl!.textContent).toContain('4');

      await clickNode(findByTestId(container, 'followup-test-copy'));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain('Reminder: Sign CO-001');
      expect(rpcControls.outboundRpcCalls).toBe(0);
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it('shows unsigned follow-up Vy bar on pending CO rows only for managers with active Sign on non-private projects', async () => {
    const linkedCo = makeChangeOrderItem({ status: 'sent', esignEnvelopeId: ENV_ID_1 });
    rpcControls.listResult = makeListResult([linkedCo]);
    rpcControls.coEsignStatusResult = {
      projectId: PROJECT_ID,
      signActive: true,
      items: [
        {
          changeOrderId: CO_ID_1,
          code: 'CO-001',
          changeOrderStatus: 'sent',
          envelopeId: ENV_ID_1,
          envelopeStatus: 'sent',
          sealStatus: null,
          signedCount: 0,
          totalSigners: 1,
          certificateCode: null,
          certificateVerifyPath: null,
          completedAt: null,
          declinedAt: null,
          voidedAt: null,
          expiredAt: null,
          canSync: false,
          needsSync: false,
          needsRelink: false,
        },
      ],
    };

    // Visible for manager with Sign ON on org project
    const c1 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={true}
        />,
        'vi',
      ),
    );
    expect(findByTestId(c1, `co-esign-followup-vy-${CO_ID_1}-trigger`)).not.toBeNull();
    await domHarness.teardownScopedDom();

    // Hidden for private project
    const c2 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Private', status: 'active', visibility: 'private' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={true}
        />,
        'vi',
      ),
    );
    expect(findByTestId(c2, `co-esign-followup-vy-${CO_ID_1}-trigger`)).toBeNull();
    await domHarness.teardownScopedDom();

    // Hidden when Sign is OFF
    const c3 = await mountInDom(
      wrap(
        <ProjectChangeOrdersPanel
          slug="demo-org"
          projectId={PROJECT_ID}
          project={{ id: PROJECT_ID, name: 'Public', status: 'active', visibility: 'org' }}
          canManage={true}
          canViewMoney={true}
          signEnabledOverride={false}
        />,
        'vi',
      ),
    );
    expect(findByTestId(c3, `co-esign-followup-vy-${CO_ID_1}-trigger`)).toBeNull();
  });

  it('maintains VI/EN i18n parity with {gm} placeholder, zero literal coworker names, zero assistant/trợ lý, and zero em/en dashes', () => {
    const viNs = viCatalog.projects.esignVy;
    const enNs = en.projects.esignVy;
    expect(Object.keys(viNs).sort()).toEqual(Object.keys(enNs).sort());

    const viFeature = viCatalog.aiMeter.features.projects_esign_handoff_draft;
    const enFeature = en.aiMeter.features.projects_esign_handoff_draft;
    expect(viFeature).toContain('{gm}');
    expect(enFeature).toContain('{gm}');

    const allStrings = [...Object.values(viNs), ...Object.values(enNs), viFeature, enFeature];
    for (const s of allStrings) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
      expect(s.toLowerCase()).not.toMatch(/trợ lý|\bassistant\b/);
    }
    for (const s of [...Object.values(enNs), enFeature]) {
      expect(s).not.toMatch(/\bMy\s+/);
    }
  });
});
