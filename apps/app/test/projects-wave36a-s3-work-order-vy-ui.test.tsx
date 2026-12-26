// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 36A Slice 3 (#11108):
// Metered @Vy Subcontractor Brief Drafter & Pre-Acceptance Delivery Auditor UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_WORK_ORDER_SCOPE_MD_MAX,
  type ProjectWorkOrderAuditSubmissionResult,
  type ProjectWorkOrderDetail,
  type ProjectWorkOrderDraftBriefPayload,
  type ProjectWorkOrderDraftBriefResult,
  type ProjectWorkOrderGetResult,
  type ProjectWorkOrderItem,
  type ProjectWorkOrderListResult,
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

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    children,
    ...rest
  }: {
    to: string;
    children?: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'org-a' }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  DialogClose: ({
    children,
    onClick,
    render: _render,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    render?: unknown;
    [key: string]: unknown;
  }) => (
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  ),
  DialogTrigger: ({
    children,
    render: _render,
    ...rest
  }: {
    children?: ReactNode;
    render?: unknown;
    [key: string]: unknown;
  }) => <span {...rest}>{children}</span>,
}));

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(e) => onCheckedChange?.(e.target.checked)}
      {...rest}
    />
  ),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  SheetContent: ({
    children,
    closeLabel: _closeLabel,
    side: _side,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    side?: string;
    [key: string]: unknown;
  }) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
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

const {
  WorkOrderVyAuditPanel,
  WorkOrderVyBriefButton,
  formatWorkOrderVyBriefMarkdown,
} = await import('../src/components/projects/work-order-vy-audit-panel.tsx');
const { ProjectWorkOrdersCard } = await import(
  '../src/components/projects/project-work-orders-card.tsx'
);
const { orpc } = await import('../src/lib/api.ts');

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const WORK_ORDER_A = '22222222-2222-4222-8222-222222222222';
const SUBMISSION_A = '33333333-3333-4333-8333-333333333333';

const SAMPLE_BRIEF_RESULT: ProjectWorkOrderDraftBriefResult = {
  projectId: PROJECT_A,
  asOfDate: '2026-12-20',
  locale: 'vi',
  agent: 'gm',
  operation: 'projects.work_order_audit',
  draft: {
    title: 'Thiết kế giao diện trang chủ',
    scopeMd: 'Thiết kế đầy đủ giao diện trang chủ desktop và mobile kèm liên kết Figma.',
    acceptanceChecklist: [
      'Hoàn thiện giao diện desktop và mobile.',
      'Bàn giao liên kết Figma đầy đủ.',
    ],
    suggestedDeliverables: ['Liên kết Figma', 'Tài liệu bàn giao PDF'],
  },
  source: 'ai',
  aiState: 'ready',
  aiUnavailable: false,
  tainted: true,
  humanApprovalRequired: true,
};

const SAMPLE_AUDIT_RESULT: ProjectWorkOrderAuditSubmissionResult = {
  projectId: PROJECT_A,
  workOrderId: WORK_ORDER_A,
  submissionId: SUBMISSION_A,
  roundNo: 1,
  asOfDate: '2026-12-20',
  locale: 'vi',
  agent: 'gm',
  operation: 'projects.work_order_audit',
  overallRisk: 'critical',
  metrics: {
    currency: 'VND',
    vendorKind: 'person',
    vatRate: 'KCT',
    agreedAmount: '3000000',
    claimedAmount: '3500000',
    effectiveAmount: '3500000',
    amountDelta: '500000',
    amountDeltaDirection: 'over',
    deliverableUrlCount: 0,
    attachmentCount: 0,
    dueOn: '2026-12-18',
    submittedOn: '2026-12-20',
    daysLate: 2,
    pitReminderRequired: true,
    scopeCharCount: 160,
    summaryCharCount: 4,
    hasBankInfo: true,
  },
  flags: [
    {
      code: 'claimed_amount_mismatch',
      severity: 'critical',
      blocking: true,
      detail: 'Đề nghị 3.500.000 VND cao hơn 500.000 VND so với thỏa thuận 3.000.000 VND.',
      deltaAmount: '500000',
      deltaDirection: 'over',
      daysLate: null,
    },
    {
      code: 'missing_deliverables',
      severity: 'critical',
      blocking: true,
      detail: 'Chưa có liên kết hoặc tệp bàn giao nào trong vòng nộp này.',
      deltaAmount: null,
      deltaDirection: null,
      daysLate: null,
    },
    {
      code: 'individual_pit_reminder',
      severity: 'info',
      blocking: false,
      detail: 'Lưu ý khấu trừ 10% thuế TNCN (Thông tư 111/2013) hoặc 08/CK-TNCN (TK 3335).',
      deltaAmount: null,
      deltaDirection: null,
      daysLate: null,
    },
  ],
  summary: 'Vòng nộp có chênh lệch số tiền và thiếu hồ sơ bàn giao cần kiểm tra trước nghiệm thu.',
  highlights: ['Đề nghị thanh toán vượt 500.000 VND so với thỏa thuận.'],
  checklistFindings: ['Yêu cầu bổ sung tệp hoặc liên kết bàn giao.'],
  source: 'deterministic',
  aiState: 'off',
  aiUnavailable: true,
  fallbackReason: 'off',
  tainted: true,
  humanApprovalRequired: true,
};

function renderSsr(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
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

function collectKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeys(v, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj as Record<string, unknown>)) {
    out.push(...collectStrings(v));
  }
  return out;
}

describe('Projects Wave 36A Slice 3: @Vy Work Order Brief & Delivery Audit UI (#11108)', () => {
  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls.length = 0;
    state.mutationHandlers.clear();
    state.client.clear();
  });

  it('keeps deep VI/EN i18n parity and complies with Vy-only brand rules', () => {
    const viKeys = collectKeys(viMessages.projects.workOrderAudit);
    const enKeys = collectKeys(en.projects.workOrderAudit);
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.aiMeter.features.projects_work_order_audit).toContain('{gm}');
    expect(en.aiMeter.features.projects_work_order_audit).toContain('{gm}');
    expect(viMessages.commands.projects.work_order.draft_brief_source).toBeTruthy();
    expect(viMessages.commands.projects.work_order.audit_submission_source).toBeTruthy();
    expect(en.commands.projects.work_order.draft_brief_source).toBeTruthy();
    expect(en.commands.projects.work_order.audit_submission_source).toBeTruthy();

    const allStrings = [
      ...collectStrings(viMessages.projects.workOrderAudit),
      ...collectStrings(en.projects.workOrderAudit),
      viMessages.aiMeter.features.projects_work_order_audit,
      en.aiMeter.features.projects_work_order_audit,
    ];
    for (const s of allStrings) {
      expect(s).not.toMatch(/\bVy\b/);
      expect(s).not.toMatch(/[\u2013\u2014]/);
      expect(s).not.toMatch(/Hỏi\s+\{gm\}|Ask\s+\{gm\}/i);
    }
  });

  it('renders deterministic risk badges and AI-off notice in SSR with accessible >= 44px touch targets', () => {
    const html = renderSsr(
      <WorkOrderVyAuditPanel
        projectId={PROJECT_A}
        workOrderId={WORK_ORDER_A}
        submissionId={SUBMISSION_A}
        initialResult={SAMPLE_AUDIT_RESULT}
      />,
      'vi',
    );
    expect(html).toContain('min-h-11');
    expect(html).toContain('work-order-vy-audit-fallback-alert');
    expect(html).toContain('work-order-audit-flag-claimed_amount_mismatch');
    expect(html).toContain('work-order-audit-flag-missing_deliverables');
    expect(html).toContain('work-order-audit-flag-individual_pit_reminder');
    expect(html).toContain('08/CK-TNCN');
    expect(html).toContain('Vy');
  });

  it('fires zero RPC mutations on mount, runs draftBrief on demand, and applies draft only on explicit click', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const applied: ProjectWorkOrderDraftBriefPayload[] = [];
    state.mutationHandlers.set('projects.workOrders.draftBrief', async () => SAMPLE_BRIEF_RESULT);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <WorkOrderVyBriefButton
                projectId={PROJECT_A}
                defaultPrompt="Thiết kế trang chủ desktop và mobile"
                onApplyDraft={(draft) => applied.push(draft)}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      expect(state.mutationCalls.length).toBe(0);

      const toggleBtn = findByTestId(
        container as unknown as FakeDomNode,
        'work-order-vy-brief-toggle',
      );
      expect(toggleBtn).not.toBeNull();
      await act(async () => {
        toggleBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      const runBtn = findByTestId(container as unknown as FakeDomNode, 'work-order-vy-brief-run');
      expect(runBtn).not.toBeNull();
      await act(async () => {
        runBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      expect(state.mutationCalls.length).toBe(1);
      expect(state.mutationCalls[0]?.route).toBe('projects.workOrders.draftBrief');
      expect(applied.length).toBe(0);

      const applyBtn = findByTestId(
        container as unknown as FakeDomNode,
        'work-order-vy-brief-apply',
      );
      expect(applyBtn).not.toBeNull();
      await act(async () => {
        applyBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      expect(applied).toEqual([SAMPLE_BRIEF_RESULT.draft]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('discards stale auditSubmission responses when org switches or cache epoch bumps', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const pending = createDeferred<ProjectWorkOrderAuditSubmissionResult>();
    state.mutationHandlers.set('projects.workOrders.auditSubmission', () => pending.promise);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <WorkOrderVyAuditPanel
                projectId={PROJECT_A}
                workOrderId={WORK_ORDER_A}
                submissionId={SUBMISSION_A}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      expect(state.mutationCalls.length).toBe(0);

      const runBtn = findByTestId(container as unknown as FakeDomNode, 'work-order-vy-audit-run');
      expect(runBtn).not.toBeNull();
      await act(async () => {
        runBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      // Switch org & bump cache epoch before the in-flight response settles
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);

      await act(async () => {
        pending.resolve(SAMPLE_AUDIT_RESULT);
        await pending.promise;
      });

      const riskBadge = findByTestId(
        container as unknown as FakeDomNode,
        'work-order-vy-audit-risk-badge',
      );
      expect(riskBadge).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('formats Vy brief markdown with checklist and deliverables clamped to scope max and omits invalid form amount/date', async () => {
    const formatted = formatWorkOrderVyBriefMarkdown(SAMPLE_BRIEF_RESULT.draft, {
      checklist: 'Tiêu chí nghiệm thu',
      deliverables: 'Sản phẩm bàn giao đề xuất',
    });
    expect(formatted).toContain(SAMPLE_BRIEF_RESULT.draft.scopeMd);
    expect(formatted).toContain('### Tiêu chí nghiệm thu');
    expect(formatted).toContain('- [ ] Hoàn thiện giao diện desktop và mobile.');
    expect(formatted).toContain('### Sản phẩm bàn giao đề xuất');
    expect(formatted).toContain('- Liên kết Figma');

    const huge = formatWorkOrderVyBriefMarkdown(
      {
        title: 'Long',
        scopeMd: 'a'.repeat(PROJECT_WORK_ORDER_SCOPE_MD_MAX + 500),
        acceptanceChecklist: ['Check 1'],
        suggestedDeliverables: ['File 1'],
      },
      { checklist: 'Checklist', deliverables: 'Deliverables' },
    );
    expect(huge.length).toBeLessThanOrEqual(PROJECT_WORK_ORDER_SCOPE_MD_MAX);

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    state.mutationHandlers.set('projects.workOrders.draftBrief', async () => SAMPLE_BRIEF_RESULT);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <WorkOrderVyBriefButton
                projectId={PROJECT_A}
                agreedAmount="not-a-number"
                dueOn="2026-13-45"
                defaultPrompt="Draft with partial form fields"
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const toggleBtn = findByTestId(
        container as unknown as FakeDomNode,
        'work-order-vy-brief-toggle',
      );
      await act(async () => {
        toggleBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      const runBtn = findByTestId(container as unknown as FakeDomNode, 'work-order-vy-brief-run');
      await act(async () => {
        runBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });

      expect(state.mutationCalls.length).toBe(1);
      const sent = state.mutationCalls[0]?.input as Record<string, unknown>;
      expect(sent.agreedAmount).toBeUndefined();
      expect(sent.dueOn).toBeUndefined();
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('wires WorkOrderVyBriefButton and WorkOrderVyAuditPanel into ProjectWorkOrdersCard dialog and drawer by default', async () => {
    const WORK_ORDER_NO_SUB = '22222222-2222-4222-8222-222222222223';
    const submittedOrder: ProjectWorkOrderItem = {
      id: WORK_ORDER_A,
      projectId: PROJECT_A,
      taskId: null,
      milestoneId: null,
      budgetLineId: null,
      vendorKind: 'person',
      vendorPartyId: null,
      vendorName: 'Nguyen Minh Anh',
      vendorContact: 'minhanh@example.com',
      vendorTaxCode: null,
      title: 'Landing page UI design',
      scopeMd: 'Design desktop and mobile landing page.',
      agreedAmount: '3000000.0000',
      currency: 'VND',
      vatRate: 'KCT',
      dueOn: '2026-12-30',
      status: 'submitted',
      acceptedAmount: null,
      acceptedVatAmount: null,
      acceptedAt: null,
      acceptedBy: null,
      expenseId: null,
      financeProposalId: null,
      payableStatus: 'none',
      hasActiveLink: true,
      linkExpiresAt: '2027-01-20T00:00:00.000Z',
      linkRevokedAt: null,
      latestRoundNo: 1,
      latestClaimedAmount: '3500000.0000',
      pitReminderRequired: true,
      createdBy: null,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };
    const sentOrderNoSub: ProjectWorkOrderItem = {
      ...submittedOrder,
      id: WORK_ORDER_NO_SUB,
      title: 'Empty sent order',
      status: 'sent',
      latestRoundNo: 0,
      latestClaimedAmount: null,
    };
    const listData: ProjectWorkOrderListResult = {
      projectId: PROJECT_A,
      financeEnabled: false,
      items: [submittedOrder, sentOrderNoSub],
      total: 2,
      summary: {
        totalCount: 2,
        openCount: 2,
        submittedCount: 1,
        acceptedCount: 0,
        agreedTotalByCurrency: { VND: '6000000.0000' },
        acceptedTotalByCurrency: {},
      },
    };
    const detailWithSubmission: ProjectWorkOrderDetail = {
      ...submittedOrder,
      submissions: [
        {
          id: SUBMISSION_A,
          workOrderId: WORK_ORDER_A,
          roundNo: 1,
          submitterName: 'Nguyen Minh Anh',
          claimedAmount: '3500000.0000',
          invoiceRef: null,
          deliveryNote: 'Delivered screens.',
          deliverableLinks: [{ url: 'https://figma.com/file/demo', label: 'Figma' }],
          bankInfo: null,
          tainted: true,
          decision: 'pending',
          decisionNote: null,
          decidedBy: null,
          decidedAt: null,
          createdAt: '2026-12-15T04:00:00.000Z',
          attachments: [],
        },
      ],
      unattachedAttachments: [],
      financeProposalLive: null,
      financeEnabled: false,
    };
    const detailNoSubmission: ProjectWorkOrderDetail = {
      ...sentOrderNoSub,
      submissions: [],
      unattachedAttachments: [],
      financeProposalLive: null,
      financeEnabled: false,
    };

    const getWithSubOpts = orpc.projects.workOrders.get.queryOptions({
      input: { projectId: PROJECT_A, workOrderId: WORK_ORDER_A },
    });
    state.client.setQueryData<ProjectWorkOrderGetResult>(getWithSubOpts.queryKey, {
      workOrder: detailWithSubmission,
    });
    const getNoSubOpts = orpc.projects.workOrders.get.queryOptions({
      input: { projectId: PROJECT_A, workOrderId: WORK_ORDER_NO_SUB },
    });
    state.client.setQueryData<ProjectWorkOrderGetResult>(getNoSubOpts.queryKey, {
      workOrder: detailNoSubmission,
    });

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <ProjectWorkOrdersCard
                slug="org-a"
                projectId={PROJECT_A}
                project={{ id: PROJECT_A, name: 'Website Redesign', status: 'active' }}
                projectCurrency="VND"
                canManage={true}
                tasks={[]}
                initialListData={listData}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      // Opening Create Work Order dialog mounts WorkOrderVyBriefButton via scopeActionSlot
      const addBtn = findByTestId(
        container as unknown as FakeDomNode,
        'project-work-order-add-btn',
      );
      expect(addBtn).not.toBeNull();
      await act(async () => {
        addBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(
        findByTestId(container as unknown as FakeDomNode, 'work-order-vy-brief-toggle'),
      ).not.toBeNull();

      // Opening Review Drawer on submitted work order mounts WorkOrderVyAuditPanel via auditPanelSlot
      const reviewSubmittedBtn = findByTestId(
        container as unknown as FakeDomNode,
        `review-work-order-${WORK_ORDER_A}`,
      );
      expect(reviewSubmittedBtn).not.toBeNull();
      await act(async () => {
        reviewSubmittedBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(
        findByTestId(container as unknown as FakeDomNode, 'work-order-vy-audit-panel'),
      ).not.toBeNull();

      // Opening Review Drawer on sent work order with zero submissions hides WorkOrderVyAuditPanel
      const reviewEmptyBtn = findByTestId(
        container as unknown as FakeDomNode,
        `review-work-order-${WORK_ORDER_NO_SUB}`,
      );
      expect(reviewEmptyBtn).not.toBeNull();
      await act(async () => {
        reviewEmptyBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(
        findByTestId(container as unknown as FakeDomNode, 'work-order-vy-audit-panel'),
      ).toBeNull();

      // Zero auto-spend RPC mutations fired during mount/dialog/drawer open
      expect(state.mutationCalls.length).toBe(0);
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });
});
