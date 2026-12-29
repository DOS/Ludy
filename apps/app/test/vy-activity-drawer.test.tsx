// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy Workspace v2 Slice 2 components (#13279):
// - VyProgressTimeline (status icons, coworker attribution, >4 collapse/expand)
// - VyEmbeddedProposalCard (inline approve, StepUpDialog MFA trigger, four-eyes, unverified signature & failed checks gates, reject, external MCP decision)
// - VyActivityDrawer (Escape close, focus landing on Back, Reply-to-task AI-on bound thread vs AI-off deterministic task/proposal comment)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxDetail, PurchaseProposal, VyActivityDetailResult, VyTimelineStep } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  detail: null as VyActivityDetailResult | null,
  // Renders the step-up dialog in a portal outside the drawer's DOM, as the real one is.
  portalStepUp: false,
  approveHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
  rejectHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ ok: true })),
  decideMcpHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({})),
  setStatusHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ taskId: 'task-1', status: 'done' })),
  createTaskHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ taskId: 'created-task-1' })),
  commentTaskHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({ commentId: 'comment-1' })),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createPortal } = await import('react-dom');
  const StepUpDialog = ({
    open,
    action,
    onVerified,
  }: {
    open: boolean;
    action: string;
    onVerified?: () => void;
  }) => {
    if (!open) return null;
    const dialog = (
      <div data-testid="mock-step-up-dialog">
        <span>{action}</span>
        <button type="button" data-testid="mock-step-up-verify" onClick={() => onVerified?.()}>
          Verify
        </button>
      </div>
    );
    return mockState.portalStepUp ? createPortal(dialog, globalThis.document.body) : dialog;
  };
  return { StepUpDialog };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
  SAFETY_POLL_MS: 120_000,
  pollEvery: () => false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key' || prop === 'queryKey') return () => path;
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'vy' && path[1] === 'activity' && path[2] === 'detail') {
              return {
                queryKey: [...path, mockState.detail?.subjectId ?? 'none'],
                queryFn: () =>
                  mockState.detail
                    ? Promise.resolve(mockState.detail)
                    : Promise.reject(new Error('Not found')),
              };
            }
            return { queryKey: path, queryFn: () => Promise.resolve(null) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown, vars: unknown) => void }) => ({
            mutationFn: async (vars: unknown) => {
              let res: unknown = {};
              if (path[0] === 'inbox' && path[1] === 'approve') res = await mockState.approveHandler(vars);
              else if (path[0] === 'inbox' && path[1] === 'reject') res = await mockState.rejectHandler(vars);
              else if (path[0] === 'externalMcp' && path[1] === 'decideProposal')
                res = await mockState.decideMcpHandler(vars);
              else if (path[0] === 'tasks' && path[1] === 'setStatus') res = await mockState.setStatusHandler(vars);
              else if (path[0] === 'tasks' && path[1] === 'create') res = await mockState.createTaskHandler(vars);
              else if (path[0] === 'tasks' && path[1] === 'comment') res = await mockState.commentTaskHandler(vars);
              return res;
            },
            onSuccess: opts?.onSuccess,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) =>
      typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED',
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyProgressTimeline } = await import('../src/components/vy/vy-progress-timeline.tsx');
const { VyEmbeddedProposalCard } = await import('../src/components/vy/vy-embedded-proposal-card.tsx');
const { VyActivityDrawer } = await import('../src/components/vy/vy-activity-drawer.tsx');
const { VyTasksRail } = await import('../src/components/vy/vy-tasks-rail.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function makeInboxDetail(overrides: Partial<InboxDetail> = {}): InboxDetail {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'finance.purchase',
    status: 'pending',
    title: 'Hoa don nha cung cap A',
    direction: 'purchase',
    revision: 1,
    sellerName: 'Cong ty A',
    buyerName: null,
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    total: '2500000',
    issueDate: '2026-12-20',
    failedChecks: 0,
    warnChecks: 0,
    unclassifiedLines: 0,
    learnedRuleIds: [],
    otherRuleLines: 0,
    signatureStatus: 'verified',
    duplicateOf: null,
    createdAt: '2026-12-20T09:00:00Z',
    requestedByAgent: null,
    requestedByMcp: null,
    extracted: true,
    expiredAfterDays: null,
    payload: null,
    reversal: null,
    voucher: {
      type: 'cash_payment',
      date: '2026-12-20',
      cashAccount: '1111',
      party: { id: '33333333-3333-4333-8333-333333333333', name: 'Cong ty A', taxCode: '0101234567' },
      personName: null,
      description: 'Thanh toan hoa don nha cung cap A',
      lines: [{ account: '6421', amount: '2500000' }],
      total: '2500000',
    },
    journalVoucher: null,
    engage: null,
    error: null,
    file: null,
    readFromFile: null,
    decidedAt: null,
    decisionNote: null,
    result: null,
    canApprove: true,
    approveReason: 'ok',
    coAuthor: false,
    canEdit: true,
    canReject: true,
    canResubmit: false,
    resubmittedAs: null,
    resubmittedFrom: null,
    extraction: null,
    canReextract: false,
    originals: [],
    voided: false,
    ...overrides,
  };
}

function makeInvoicePayload(overrides: Partial<PurchaseProposal> = {}): PurchaseProposal {
  return {
    seller: { name: 'Cong ty A', taxCode: '0101234567', address: null, email: null, phone: null },
    buyer: { name: 'Cong ty B', taxCode: '0107654321', address: null, email: null, phone: null },
    invoice: {
      template: '1',
      series: '1C26TAA',
      number: '00001234',
      issueDate: '2026-12-20',
      currency: 'VND',
      paymentMethod: 'CK',
      taxAuthorityCode: null,
      subtotal: '2500000',
      vatTotal: '0',
      total: '2500000',
    },
    lines: [
      {
        lineNo: 1,
        description: 'Dich vu van hanh',
        unit: 'goi',
        quantity: '1',
        unitPrice: '2500000',
        amount: '2500000',
        vatRate: '0%',
        reason: 'Default rule',
        account: '6421',
      },
    ],
    journal: [
      { lineNo: 1, accountCode: '6421', debit: '2500000', credit: '0', memo: 'Chi phi' },
      { lineNo: 2, accountCode: '331', debit: '0', credit: '2500000', memo: 'Phai tra' },
    ],
    checks: [],
    sourceFileId: '88888888-8888-4888-8888-888888888888',
    extractionMethod: 'einvoice_xml',
    ...overrides,
  };
}

describe('Vy Workspace v2 Slice 2 Drawer, Timeline & Embedded Proposal (#13279)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.qc.clear();
    mockState.detail = null;
    mockState.portalStepUp = false;
    mockState.approveHandler.mockReset().mockResolvedValue({});
    mockState.rejectHandler.mockReset().mockResolvedValue({ ok: true });
    mockState.decideMcpHandler.mockReset().mockResolvedValue({});
    mockState.setStatusHandler.mockReset().mockResolvedValue({ taskId: 'task-1', status: 'done' });
    mockState.createTaskHandler.mockReset().mockResolvedValue({ taskId: 'created-task-1' });
    mockState.commentTaskHandler.mockReset().mockResolvedValue({ commentId: 'comment-1' });
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function mountNode(element: ReactNode): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>{element}</I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    return container;
  }

  it('renders VyProgressTimeline steps, distinguishes current user vs other member, and collapses/expands leading done steps', async () => {
    const steps: VyTimelineStep[] = [1, 2, 3, 4, 5, 6].map((n) => ({
      id: `step-${n}`,
      stepOrder: n,
      kind: n === 6 ? 'proposal_created' : 'checkpoint',
      status: n === 6 ? 'needs_attention' : 'done',
      coworkerKey: n === 6 ? null : 'finance',
      coworkerName: n === 6 ? null : 'Ly',
      actorType: n === 6 ? 'user' : 'agent',
      isCurrentUser: n === 6 ? false : undefined,
      summary: `Buoc ${n}`,
      occurredAt: `2026-12-27T08:0${n}:00Z`,
      source: 'step',
    }));

    const container = await mountNode(<VyProgressTimeline steps={steps} />);
    expect(container.querySelectorAll('[data-testid="vy-timeline-step"]').length).toBe(2);
    expect(container.textContent).toContain('Thành viên');
    const toggle = container.querySelector('[data-testid="vy-timeline-toggle-earlier"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.textContent).toContain('4');

    await act(async () => {
      clickNode(toggle);
    });
    expect(container.querySelectorAll('[data-testid="vy-timeline-step"]').length).toBe(6);
  });

  it('preserves R2/R3 StepUpDialog MFA, four-eyes, unverified-signature/failed-checks gates, and reject flow in VyEmbeddedProposalCard', async () => {
    // 1. Step-up required opens StepUpDialog rather than bypassing MFA.
    mockState.approveHandler.mockRejectedValueOnce(Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED' }));
    const c1 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail()}
        externalMcpProposal={null}
      />,
    );
    expect(c1.querySelector('[data-testid="vy-embedded-proposal-amount"]')?.textContent).toBeTruthy();
    await act(async () => {
      clickNode(c1.querySelector('[data-testid="vy-embedded-proposal-approve"]')!);
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(mockState.approveHandler).toHaveBeenCalledTimes(1);
    expect(c1.querySelector('[data-testid="mock-step-up-dialog"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 2. Four-eyes disables approve and shows clear notice.
    const c2 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({ canApprove: false, approveReason: 'four_eyes' })}
        externalMcpProposal={null}
      />,
    );
    expect(c2.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    expect(c2.querySelector('[data-testid="vy-embedded-proposal-ineligible"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 3. Unverified signature + failed checks keep Approve disabled until both checkboxes are checked; Reject sends reason.
    const c3 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({ signatureStatus: 'unverified', failedChecks: 1 })}
        externalMcpProposal={null}
      />,
    );
    const approveBtn = c3.querySelector('[data-testid="vy-embedded-proposal-approve"]')!;
    expect(approveBtn.disabled).toBe(true);
    await act(async () => {
      clickNode(c3.querySelector('[data-testid="vy-embedded-proposal-signature-check"]')!);
      clickNode(c3.querySelector('[data-testid="vy-embedded-proposal-failed-check"]')!);
    });
    expect(approveBtn.disabled).toBe(false);

    await act(async () => {
      clickNode(c3.querySelector('[data-testid="vy-embedded-proposal-reject"]')!);
    });
    const reasonInput = c3.querySelector('[data-testid="vy-embedded-proposal-reject-reason"]')!;
    await act(async () => {
      typeInput(reasonInput, 'Sai ma so thue');
    });
    await act(async () => {
      clickNode(c3.querySelector('[data-testid="vy-embedded-proposal-reject-confirm"]')!);
    });
    expect(mockState.rejectHandler).toHaveBeenCalledWith({
      id: '11111111-1111-4111-8111-111111111111',
      reason: 'Sai ma so thue',
    });
    await domHarness.teardownScopedDom();

    // 4. External MCP proposal shows arguments + tainted warning and hides approve/reject for non-admin members.
    const c4 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="gm"
        coworkerName="Vy"
        proposal={null}
        canDecideExternalMcp={false}
        externalMcpProposal={{
          id: '44444444-4444-4444-8444-444444444444',
          serverId: '55555555-5555-4555-8555-555555555555',
          serverName: 'CRM',
          toolName: 'crm.sync',
          arguments: { contact: 'acme' },
          summary: 'Sync contact to CRM',
          tainted: true,
          status: 'pending',
          proposedBy: '66666666-6666-4666-8666-666666666666',
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          executedAt: null,
          resultPreview: null,
          errorMessage: null,
          createdAt: '2026-12-27T08:00:00Z',
        }}
      />,
    );
    expect(c4.querySelector('[data-testid="vy-embedded-mcp-arguments"]')?.textContent).toContain('acme');
    expect(c4.querySelector('[data-testid="vy-embedded-mcp-approve"]')).toBeNull();
    expect(c4.querySelector('[data-testid="vy-embedded-mcp-admin-only"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 5. Large engage proposal (>10 fields) disables inline Approve and guides user to openFullDetail so no hidden fields are approved.
    const c5 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="marketing"
        coworkerName="My"
        proposal={makeInboxDetail({
          kind: 'engage.broadcast',
          voucher: null,
          engage: {
            command: 'engage.broadcast.send',
            about: [
              { label: 'channel', value: 'Zalo OA' },
              { label: 'zaloBroadcastText', value: 'Khuyen mai thang 12' },
              { label: 'zaloBroadcastAudience', value: '1200 khach hang' },
              { label: 'zaloBroadcastCost', value: '600000 VND' },
              { label: 'zaloBroadcastCap', value: '2000/thang' },
              { label: 'zaloBroadcastCooldown', value: '7 ngay' },
            ],
            fields: Array.from({ length: 6 }, (_, i) => ({
              key: `Field ${i}`,
              value: `Body ${i}`,
              long: false,
            })),
          },
        })}
        externalMcpProposal={null}
      />,
    );
    expect(c5.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    expect(c5.querySelector('[data-testid="vy-embedded-proposal-open-full-notice"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 6. Journal voucher renders every posting line (account, debit/credit, party, memo, costObject) before enabling inline Approve;
    //    journal vouchers exceeding 10 lines force opening full Inbox detail.
    const c6 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          kind: 'finance.journal_voucher',
          voucher: null,
          journalVoucher: {
            date: '2026-12-27',
            description: 'Hach toan chi phi thue van phong',
            total: '15000000',
            lines: [
              {
                account: '6422',
                party: { id: '77777777-7777-4777-8777-777777777777', name: 'Cong ty Van Phong A', taxCode: '0109999999' },
                debit: '15000000',
                credit: '0',
                memo: 'Tien thue thang 12',
                costObject: { kind: 'department', code: 'OPS' },
              },
              {
                account: '331',
                party: { id: '77777777-7777-4777-8777-777777777777', name: 'Cong ty Van Phong A', taxCode: '0109999999' },
                debit: '0',
                credit: '15000000',
                memo: 'Phai tra nha cung cap',
              },
            ],
          },
        })}
        externalMcpProposal={null}
      />,
    );
    const jvPreviewText = c6.querySelector('[data-testid="vy-embedded-proposal-preview"]')?.textContent ?? '';
    expect(jvPreviewText).toContain('6422');
    expect(jvPreviewText).toContain('331');
    expect(jvPreviewText).toContain('Cong ty Van Phong A');
    expect(jvPreviewText).toContain('Tien thue thang 12');
    expect(jvPreviewText).toContain('department:OPS');
    expect(c6.querySelector('[data-testid="vy-embedded-proposal-approve"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    const c7 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          kind: 'finance.journal_voucher',
          voucher: null,
          journalVoucher: {
            date: '2026-12-27',
            description: 'Phieu hach toan nhieu dong',
            total: '12000000',
            lines: Array.from({ length: 12 }, (_, idx) => ({
              account: idx % 2 === 0 ? '6422' : '331',
              party: null,
              debit: idx % 2 === 0 ? '2000000' : '0',
              credit: idx % 2 === 1 ? '2000000' : '0',
            })),
          },
        })}
        externalMcpProposal={null}
      />,
    );
    expect(c7.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    expect(c7.querySelector('[data-testid="vy-embedded-proposal-open-full-notice"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 7. External MCP reject triggering StepUpDialog must resend decision: 'reject' (never 'approve') after verification.
    mockState.decideMcpHandler.mockRejectedValueOnce({ code: 'STEP_UP_REQUIRED' });
    mockState.decideMcpHandler.mockResolvedValueOnce({});
    const c8 = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="gm"
        coworkerName="Vy"
        proposal={null}
        canDecideExternalMcp={true}
        externalMcpProposal={{
          id: '44444444-4444-4444-8444-444444444444',
          serverId: '55555555-5555-4555-8555-555555555555',
          serverName: 'CRM',
          toolName: 'crm.delete',
          arguments: { id: 'abc' },
          summary: 'Delete CRM record',
          tainted: true,
          status: 'pending',
          proposedBy: '66666666-6666-4666-8666-666666666666',
          decidedBy: null,
          decidedAt: null,
          decisionNote: null,
          executedAt: null,
          resultPreview: null,
          errorMessage: null,
          createdAt: '2026-12-27T08:00:00Z',
        }}
      />,
    );
    await act(async () => {
      clickNode(c8.querySelector('[data-testid="vy-embedded-mcp-reject"]')!);
    });
    await act(async () => {
      clickNode(c8.querySelector('[data-testid="vy-embedded-mcp-reject-confirm"]')!);
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(c8.querySelector('[data-testid="mock-step-up-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(c8.querySelector('[data-testid="mock-step-up-verify"]')!);
    });
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(mockState.decideMcpHandler).toHaveBeenCalledTimes(2);
    expect(mockState.decideMcpHandler).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        proposalId: '44444444-4444-4444-8444-444444444444',
        decision: 'reject',
      }),
    );
  });

  it('blocks inline approval for finance.journal.reverse and enforces invoice BLOCKING_CHECK_IDS and unclassified-account guards (#13428)', async () => {
    // 1. Reversal proposal cannot be blind-approved inline; routes user to full detail screen.
    const rev = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          kind: 'finance.journal_reversal',
          title: 'Dao but toan ngay 20/12',
          total: null,
          voucher: null,
          reversal: {
            entryId: '99999999-9999-4999-8999-999999999999',
            entryDate: '2026-12-20',
            reason: 'Sai tai khoan chi phi',
          },
        })}
        externalMcpProposal={null}
      />,
    );
    expect(rev.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    const revNotice = rev.querySelector('[data-testid="vy-embedded-proposal-open-full-notice"]');
    expect(revNotice).not.toBeNull();
    expect(revNotice?.textContent).toContain('đảo bút toán');
    expect(rev.querySelector('[data-testid="vy-embedded-proposal-reject"]')).not.toBeNull();
    expect(rev.querySelector('[data-testid="vy-embedded-proposal-full-link"]')?.getAttribute('href')).toBe(
      '/test-org/inbox/11111111-1111-4111-8111-111111111111',
    );
    await domHarness.teardownScopedDom();

    // 2. Invoice with blocking check (lines_sum fail) hides inline Approve and never offers the failed-check override checkbox.
    const blocked = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          voucher: null,
          failedChecks: 1,
          payload: makeInvoicePayload({
            checks: [{ id: 'lines_sum', status: 'fail', message: 'Lines do not sum to subtotal' }],
          }),
        })}
        externalMcpProposal={null}
      />,
    );
    expect(blocked.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    expect(blocked.querySelector('[data-testid="vy-embedded-proposal-failed-check"]')).toBeNull();
    expect(blocked.querySelector('[data-testid="vy-embedded-proposal-blocked-notice"]')).not.toBeNull();
    expect(blocked.querySelector('[data-testid="vy-embedded-proposal-reject"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 3. Invoice with unclassified account ('000') hides inline Approve and asks user to open full detail.
    const unclassified = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          voucher: null,
          unclassifiedLines: 1,
          payload: makeInvoicePayload({
            lines: [
              {
                lineNo: 1,
                description: 'Muc chua phan loai',
                unit: 'cai',
                quantity: '1',
                unitPrice: '2500000',
                amount: '2500000',
                vatRate: '0%',
                reason: 'No rule matched',
                account: '000',
              },
            ],
          }),
        })}
        externalMcpProposal={null}
      />,
    );
    expect(unclassified.querySelector('[data-testid="vy-embedded-proposal-approve"]')).toBeNull();
    const unclassNotice = unclassified.querySelector('[data-testid="vy-embedded-proposal-unclassified-notice"]');
    expect(unclassNotice).not.toBeNull();
    expect(unclassNotice?.textContent).toContain('1');
    expect(unclassified.querySelector('[data-testid="vy-embedded-proposal-reject"]')).not.toBeNull();
    await domHarness.teardownScopedDom();

    // 4. Invoice with only a non-blocking failed check and classified accounts still supports inline Approve after explicit confirmation.
    const warnOnly = await mountNode(
      <VyEmbeddedProposalCard
        slug="test-org"
        coworkerKey="finance"
        coworkerName="Ly"
        proposal={makeInboxDetail({
          voucher: null,
          failedChecks: 1,
          payload: makeInvoicePayload({
            checks: [{ id: 'buyer_tax_code', status: 'fail', message: 'Buyer tax code mismatch' }],
          }),
        })}
        externalMcpProposal={null}
      />,
    );
    const approveBtn = warnOnly.querySelector('[data-testid="vy-embedded-proposal-approve"]')!;
    expect(approveBtn).not.toBeNull();
    expect(approveBtn.disabled).toBe(true);
    expect(warnOnly.querySelector('[data-testid="vy-embedded-proposal-blocked-notice"]')).toBeNull();
    await act(async () => {
      clickNode(warnOnly.querySelector('[data-testid="vy-embedded-proposal-failed-check"]')!);
    });
    expect(approveBtn.disabled).toBe(false);
    await domHarness.teardownScopedDom();

    // 5. If proposal status changes while waiting for 2FA (STEP_UP_REQUIRED), StepUpDialog closes without resending approve.
    mockState.approveHandler.mockReset().mockRejectedValueOnce(Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED' }));
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyEmbeddedProposalCard
              slug="test-org"
              coworkerKey="finance"
              coworkerName="Ly"
              proposal={makeInboxDetail({ status: 'pending' })}
              externalMcpProposal={null}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-embedded-proposal-approve"]')!);
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(container.querySelector('[data-testid="mock-step-up-dialog"]')).not.toBeNull();
    // Simulate another member executing the proposal (same revision, status flips to executed).
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyEmbeddedProposalCard
              slug="test-org"
              coworkerKey="finance"
              coworkerName="Ly"
              proposal={makeInboxDetail({ status: 'executed' })}
              externalMcpProposal={null}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(container.querySelector('[data-testid="mock-step-up-dialog"]')).toBeNull();
    expect(mockState.approveHandler).toHaveBeenCalledTimes(1);
    await domHarness.teardownScopedDom();
  });

  it('routes Reply-to-task through bound Vy thread when AI is on, and falls back deterministically to review task + comment when AI is off', async () => {
    const proposal = makeInboxDetail();
    mockState.detail = {
      subjectType: 'proposal',
      subjectId: proposal.id,
      title: proposal.title,
      description: null,
      lifecycleStatus: 'ready_for_review',
      coworkerKey: 'finance',
      coworkerName: 'Ly',
      dueAt: null,
      createdAt: proposal.createdAt,
      updatedAt: proposal.createdAt,
      taskId: null,
      taskStatus: null,
      proposalId: proposal.id,
      linkedThreadId: null,
      deepLink: `/inbox/${proposal.id}`,
      steps: [
        {
          id: 's1',
          stepOrder: 1,
          kind: 'proposal_created',
          status: 'needs_attention',
          coworkerKey: 'finance',
          coworkerName: 'Ly',
          actorType: 'agent',
          summary: 'Da tao de xuat',
          occurredAt: proposal.createdAt,
          source: 'step',
        },
      ],
      embeddedProposal: proposal,
      externalMcpProposal: null,
      sourceRecords: [{ id: proposal.id, label: proposal.title, kind: 'proposal', href: `/inbox/${proposal.id}` }],
    };

    // AI-on mode: routes through onReplyWithVy and Escape calls onBack.
    const onBack = vi.fn();
    const onOpenChat = vi.fn();
    const onReplyWithVy = vi.fn(async () => true);

    const cAiOn = await mountNode(
      <VyActivityDrawer
        slug="test-org"
        gmName="Vy"
        selected={{ subjectType: 'proposal', subjectId: proposal.id }}
        canUseVy={true}
        canOpenVyThread={true}
        onBack={onBack}
        onOpenChatThread={onOpenChat}
        onReplyWithVy={onReplyWithVy}
      />,
    );
    const input = cAiOn.querySelector('[data-testid="vy-activity-reply-input"]')!;
    await act(async () => {
      typeInput(input, 'Kiem tra lai thue GTGT');
    });
    await act(async () => {
      cAiOn.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(onReplyWithVy).toHaveBeenCalledWith(mockState.detail, 'Kiem tra lai thue GTGT');

    // If AI-on Reply-to-task fails (returns false), show error and NEVER fall through to public kernel.task.comment!
    onReplyWithVy.mockResolvedValueOnce(false);
    await act(async () => {
      typeInput(input, 'Thu gui lai khi stream loi');
    });
    await act(async () => {
      cAiOn.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(mockState.createTaskHandler).not.toHaveBeenCalled();
    expect(mockState.commentTaskHandler).not.toHaveBeenCalled();
    expect(cAiOn.querySelector('[data-testid="vy-activity-reply-error"]')).not.toBeNull();

    await act(async () => {
      cAiOn.querySelector('[data-testid="vy-activity-drawer"]')!.dispatchEvent({
        type: 'keydown',
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onBack).toHaveBeenCalledTimes(1);
    await domHarness.teardownScopedDom();

    // AI-off mode: creates linked review task with proposalId and posts task comment without calling Vy chat.
    const onReplyOff = vi.fn(async () => true);
    const cAiOff = await mountNode(
      <VyActivityDrawer
        slug="test-org"
        gmName="Vy"
        selected={{ subjectType: 'proposal', subjectId: proposal.id }}
        canUseVy={false}
        canOpenVyThread={false}
        onBack={vi.fn()}
        onOpenChatThread={vi.fn()}
        onReplyWithVy={onReplyOff}
      />,
    );
    const inputOff = cAiOff.querySelector('[data-testid="vy-activity-reply-input"]')!;
    await act(async () => {
      typeInput(inputOff, 'Ghi chu noi bo cho ke toan');
    });
    await act(async () => {
      cAiOff.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(onReplyOff).not.toHaveBeenCalled();
    expect(mockState.createTaskHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        proposalId: proposal.id,
        assigneePositionId: null,
      }),
    );
    expect(mockState.commentTaskHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'created-task-1',
        body: 'Ghi chu noi bo cho ke toan',
      }),
    );

    // Second AI-off reply before detailQuery refetches must reuse created-task-1 instead of creating a duplicate task.
    await act(async () => {
      typeInput(inputOff, 'Bo sung them ghi chu thu hai');
    });
    await act(async () => {
      cAiOff.querySelector('[data-testid="vy-activity-reply-form"]')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    for (let i = 0; i < 6; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(mockState.createTaskHandler).toHaveBeenCalledTimes(1);
    expect(mockState.commentTaskHandler).toHaveBeenCalledTimes(2);
    expect(mockState.commentTaskHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: 'created-task-1',
        body: 'Bo sung them ghi chu thu hai',
      }),
    );
  });

  function makeProposalActivity(): VyActivityDetailResult {
    const proposal = makeInboxDetail();
    return {
      subjectType: 'proposal',
      subjectId: proposal.id,
      title: proposal.title,
      description: null,
      lifecycleStatus: 'ready_for_review',
      coworkerKey: 'finance',
      coworkerName: 'Ly',
      dueAt: null,
      createdAt: proposal.createdAt,
      updatedAt: proposal.createdAt,
      taskId: null,
      taskStatus: null,
      proposalId: proposal.id,
      linkedThreadId: null,
      deepLink: `/inbox/${proposal.id}`,
      steps: [
        {
          id: 's1',
          stepOrder: 1,
          kind: 'proposal_created',
          status: 'needs_attention',
          coworkerKey: 'finance',
          coworkerName: 'Ly',
          actorType: 'agent',
          summary: 'Da tao de xuat',
          occurredAt: proposal.createdAt,
          source: 'step',
        },
      ],
      embeddedProposal: proposal,
      externalMcpProposal: null,
      sourceRecords: [],
    };
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function pressKey(node: FakeDomNode, key: string, extra: Record<string, unknown> = {}): Promise<void> {
    await act(async () => {
      node.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true, ...extra });
    });
  }

  function mountDrawer(activity: VyActivityDetailResult, onBack: () => void): Promise<FakeDomNode> {
    mockState.detail = activity;
    return mountNode(
      <VyActivityDrawer
        slug="test-org"
        gmName="Vy"
        selected={{ subjectType: 'proposal', subjectId: activity.subjectId }}
        canUseVy={true}
        canOpenVyThread={true}
        onBack={onBack}
        onOpenChatThread={vi.fn()}
        onReplyWithVy={vi.fn(async () => true)}
      />,
    );
  }

  it('keeps the drawer open on Escape inside the step-up dialog or during IME composition (#13623)', async () => {
    mockState.portalStepUp = true;
    mockState.approveHandler.mockRejectedValueOnce(
      Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED' }),
    );
    const onBack = vi.fn();
    const container = await mountDrawer(makeProposalActivity(), onBack);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-embedded-proposal-approve"]')!);
    });
    await settle();

    const body = globalThis.document.body as unknown as FakeDomNode;
    const verify = body.querySelector('[data-testid="mock-step-up-verify"]')!;
    expect(verify).not.toBeNull();
    // The dialog is outside the drawer's DOM, though inside its React tree.
    expect(container.querySelector('[data-testid="mock-step-up-verify"]')).toBeNull();
    await pressKey(verify, 'Escape');
    expect(onBack).not.toHaveBeenCalled();

    const input = container.querySelector('[data-testid="vy-activity-reply-input"]')!;
    await pressKey(input, 'Escape', { isComposing: true, keyCode: 229 });
    expect(onBack).not.toHaveBeenCalled();

    await pressKey(input, 'Escape');
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('says a progress change politely but not the first load, and gives each step its status in words (#13623)', async () => {
    const activity = makeProposalActivity();
    const container = await mountDrawer(activity, vi.fn());
    const announcement = container.querySelector('[data-testid="vy-activity-drawer-announcement"]')!;
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.textContent).toBe('');
    expect(container.querySelector('[data-testid="vy-timeline-step-status"]')?.textContent).toBe('Cần chú ý');

    mockState.detail = {
      ...activity,
      lifecycleStatus: 'approved',
      steps: [
        { ...activity.steps[0]!, status: 'done' },
        { ...activity.steps[0]!, id: 's2', stepOrder: 2, kind: 'human_decision', status: 'done', summary: 'Da duyet' },
        { ...activity.steps[0]!, id: 's3', stepOrder: 3, kind: 'completed', status: 'upcoming', summary: 'Ghi so' },
      ],
    };
    await act(async () => {
      await mockState.qc.refetchQueries();
    });
    await settle();
    expect(announcement.textContent).toContain('Tiến độ đã cập nhật');
    expect(announcement.textContent).toContain('Da duyet');
    expect(announcement.textContent).not.toContain('Ghi so');
    expect(
      container.querySelectorAll('[data-testid="vy-timeline-step-status"]').map((node) => node.textContent),
    ).toEqual(['Đã xong', 'Đã xong', 'Sắp tới']);
  });

  it('moves the focus through the rail items with the arrow keys and skips a collapsed section (#13623)', async () => {
    const container = await mountNode(
      <VyTasksRail
        filter="all"
        onFilterChange={vi.fn()}
        items={[
          { id: 'a', source: 'task', section: 'inProgress', status: 'inProgress', title: 'A', timestamp: '' },
          { id: 'b', source: 'task', section: 'inProgress', status: 'inProgress', title: 'B', timestamp: '' },
          { id: 'c', source: 'task', section: 'suggested', status: 'suggested', title: 'C', timestamp: '' },
          // Completed is collapsed until it is opened.
          { id: 'd', source: 'task', section: 'completed', status: 'all', title: 'D', timestamp: '' },
        ]}
      />,
    );
    const row = (id: string) => container.querySelector(`[data-vy-rail-item-id="${id}"]`)!;
    const focused = () =>
      (globalThis.document.activeElement as unknown as FakeDomNode | null)?.getAttribute('data-vy-rail-item-id');

    row('a').focus();
    await pressKey(row('a'), 'ArrowDown');
    expect(focused()).toBe('b');
    await pressKey(row('b'), 'ArrowDown');
    expect(focused()).toBe('c');
    await pressKey(row('c'), 'ArrowDown');
    expect(focused()).toBe('a');
    await pressKey(row('a'), 'ArrowUp');
    expect(focused()).toBe('c');
    await pressKey(row('c'), 'Home');
    expect(focused()).toBe('a');
    await pressKey(row('a'), 'End');
    expect(focused()).toBe('c');
  });
});
