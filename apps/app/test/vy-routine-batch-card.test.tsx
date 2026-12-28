// SPDX-License-Identifier: AGPL-3.0-only
// Component and helper tests for Vy Routines live coworker readiness badges & 1-Click Routine Batch Approval Card
// (#13563, Refs #13366):
// - Live coworker readiness (kernel.coworker.readiness.list) across all 6 states in starter gallery & routine rows,
//   with /$slug/agents strictly gated to owner/admin and zero "Hỏi Ly/Dy/Uy" buttons (DESIGN.md 1.1).
// - 1-click batch approval (kernel.proposal.approve_run_batch) + single StepUpDialog MFA retry for R3.
// - Batch rejection (kernel.proposal.reject_run_batch) passing per-item revision + STALE_REVISION refresh handling.
// - singleReviewItems separation with inline summary and 1-tap Duyệt / Từ chối (kernel.proposal.approve / reject).
// - Partial refusal feedback (BULK_NOT_ALLOWED, STALE_REVISION, FOUR_EYES_REQUIRED, NOT_ELIGIBLE).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COWORKER_ROSTER,
  type CoworkerReadinessItem,
  type VyRoutineRunProposalItem,
  type VyRoutineRunProposalsResult,
  type VyRoutineRunView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routines: [] as VyRoutineView[],
  runs: [] as VyRoutineRunView[],
  readiness: [] as CoworkerReadinessItem[],
  runProposals: null as VyRoutineRunProposalsResult | null,
  inboxDetailById: {} as Record<string, unknown>,
  runProposalsFetchCount: 0,
  approveRunBatchHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  rejectRunBatchHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  inboxApproveHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  inboxRejectHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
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
  useNavigate: () => vi.fn(),
  useParams: () => ({ slug: 'test-org' }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => true,
  SAFETY_POLL_MS: 120_000,
  pollEvery: () => false,
}));

vi.mock('../src/lib/auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/auth.ts')>();
  return {
    ...actual,
    getConfig: () => ({
      authUrl: 'https://auth.example.test',
      authAnonKey: null,
      aiEnabled: true,
      inboundEnabled: false,
      mailEnabled: false,
      modules: [],
      mcpEnabled: true,
      externalAgentProvisioning: true,
    }),
  };
});

vi.mock('../src/lib/coworker-chat.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/coworker-chat.ts')>();
  return {
    ...actual,
    listCoworkers: vi.fn(async () => ({
      enabled: true,
      provisioningEnabled: true,
      coworkers: [],
    })),
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    StepUpDialog: ({
      open,
      action,
      onVerified,
      onCancel,
    }: {
      open: boolean;
      action: string;
      onVerified: () => Promise<void> | void;
      onCancel: () => void;
    }) =>
      open
        ? h(
            'div',
            { 'data-testid': 'mock-step-up-dialog' },
            h('p', { 'data-testid': 'mock-step-up-action' }, action),
            h(
              'button',
              { type: 'button', 'data-testid': 'mock-step-up-verify', onClick: () => void onVerified() },
              'Verify 2FA',
            ),
            h(
              'button',
              { type: 'button', 'data-testid': 'mock-step-up-cancel', onClick: () => onCancel() },
              'Cancel 2FA',
            ),
          )
        : null,
  };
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

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-mock-dialog': 'true' }, children) : null,
    DialogContent: ({ children, closeLabel: _c, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      h('div', rest, children),
    DialogHeader: ({ children }: { children?: ReactNode }) => h('div', null, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children }: { children?: ReactNode }) => h('div', null, children),
  };
});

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
          return (opts?: { input?: Record<string, unknown> }) => {
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'list') {
              return { queryKey: path, queryFn: () => Promise.resolve(mockState.routines) };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runsList') {
              return { queryKey: path, queryFn: () => Promise.resolve(mockState.runs) };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'coworkerReadiness') {
              return {
                queryKey: path,
                queryFn: () => Promise.resolve({ coworkers: mockState.readiness }),
              };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runProposals') {
              return {
                queryKey: [...path, opts?.input?.runId ?? 'none'],
                queryFn: () => {
                  mockState.runProposalsFetchCount += 1;
                  return mockState.runProposals
                    ? Promise.resolve(mockState.runProposals)
                    : Promise.reject(new Error('Run proposals not found'));
                },
              };
            }
            if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'runDetail') {
              return {
                queryKey: [...path, opts?.input?.runId ?? 'none'],
                queryFn: () => Promise.resolve({ run: mockState.runs[0], proposals: [] }),
              };
            }
            if (path[0] === 'inbox' && path[1] === 'get') {
              const id = String(opts?.input?.id ?? 'none');
              return {
                queryKey: [...path, id],
                queryFn: () =>
                  mockState.inboxDetailById[id]
                    ? Promise.resolve(mockState.inboxDetailById[id])
                    : Promise.reject(new Error('Inbox detail not mocked')),
              };
            }
            return { queryKey: path, queryFn: () => Promise.resolve([]) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: {
            onSuccess?: (data: unknown, vars: unknown) => void;
            onError?: (e: unknown, vars: unknown) => void;
            onSettled?: () => void;
          }) => ({
            mutationFn: async (vars: unknown) => {
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'approveRunBatch') {
                return await mockState.approveRunBatchHandler(vars);
              }
              if (path[0] === 'vy' && path[1] === 'routines' && path[2] === 'rejectRunBatch') {
                return await mockState.rejectRunBatchHandler(vars);
              }
              if (path[0] === 'inbox' && path[1] === 'approve') {
                return await mockState.inboxApproveHandler(vars);
              }
              if (path[0] === 'inbox' && path[1] === 'reject') {
                return await mockState.inboxRejectHandler(vars);
              }
              return {};
            },
            onSuccess: opts?.onSuccess,
            onError: opts?.onError,
            onSettled: opts?.onSettled,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: mockState.qc,
    errorMessage: (e: unknown) => {
      if (e instanceof Error) return e.message;
      if (e && typeof e === 'object' && 'code' in e) return String((e as { code: unknown }).code);
      return String(e);
    },
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  coworkerReadinessBadgeVariant,
  findUnavailableAddOnCoworkers,
  resolveLiveCoworkerReadinessState,
} = await import('../src/lib/vy-routines.ts');
const { VyRoutineBatchCard } = await import('../src/components/vy/vy-routine-batch-card.tsx');
const { VyRoutinesPanel } = await import('../src/components/vy/vy-routines-panel.tsx');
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

const RUN_ID = '22222222-2222-4222-8222-222222222222';
const PROPOSAL_BATCH_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const PROPOSAL_BATCH_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PROPOSAL_SINGLE_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const PROPOSAL_SINGLE_FOUR_EYES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const PROPOSAL_DECIDED_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';

function makeProposalItem(overrides: Partial<VyRoutineRunProposalItem> = {}): VyRoutineRunProposalItem {
  return {
    id: PROPOSAL_BATCH_1,
    kind: 'finance.voucher',
    command: 'finance.voucher.record',
    status: 'pending',
    title: 'Phiếu thu khách hàng ABC',
    revision: 2,
    coworkerKey: 'finance',
    stepId: null,
    legalEntityId: '99999999-9999-4999-8999-999999999999',
    total: '12500000',
    currency: 'VND',
    issueDate: '2026-12-28',
    sellerName: 'Công ty TNHH ABC',
    failedChecks: 0,
    warnChecks: 0,
    anomalyChecks: 0,
    signatureStatus: 'verified',
    isSingleApprovalOnly: false,
    canApprove: true,
    approveRefusalCode: null,
    createdAt: '2026-12-28T01:00:00Z',
    decidedAt: null,
    ...overrides,
  };
}

function makeGroupedProposals(overrides: Partial<VyRoutineRunProposalsResult> = {}): VyRoutineRunProposalsResult {
  return {
    runId: RUN_ID,
    runStatus: 'waiting_approval',
    batchEligibleItems: [
      makeProposalItem({ id: PROPOSAL_BATCH_1, revision: 2, title: 'Phiếu thu khách hàng ABC', total: '12500000' }),
      makeProposalItem({
        id: PROPOSAL_BATCH_2,
        revision: 3,
        title: 'Gia hạn hợp đồng định kỳ DEF',
        command: 'crm.retainer.renewal_approve',
        coworkerKey: 'sales',
        sellerName: 'Công ty DEF',
        total: '8400000',
      }),
    ],
    singleReviewItems: [
      makeProposalItem({
        id: PROPOSAL_SINGLE_1,
        revision: 1,
        title: 'Chi chiến dịch quảng cáo tháng 12',
        command: 'ads.campaign.launch',
        coworkerKey: 'marketing',
        sellerName: 'Meta Ads',
        total: '25000000',
        isSingleApprovalOnly: true,
        anomalyChecks: 1,
        canApprove: true,
      }),
      makeProposalItem({
        id: PROPOSAL_SINGLE_FOUR_EYES,
        revision: 1,
        title: 'Chi thanh toán nhà cung cấp XYZ',
        command: 'finance.supplier_payment.pay',
        coworkerKey: 'finance',
        sellerName: 'Công ty XYZ',
        total: '45000000',
        isSingleApprovalOnly: true,
        canApprove: false,
        approveRefusalCode: 'FOUR_EYES_REQUIRED',
      }),
    ],
    decidedItems: [
      makeProposalItem({
        id: PROPOSAL_DECIDED_1,
        status: 'approved',
        title: 'Phiếu thu đã duyệt trước đó',
        decidedAt: '2026-12-28T01:05:00Z',
      }),
    ],
    requiresStepUp: true,
    ...overrides,
  };
}

function makeRoutine(overrides: Partial<VyRoutineView> = {}): VyRoutineView {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    ownerUserId: 'user-1',
    legalEntityId: null,
    name: 'Tổng hợp sáng & kiểm tra quá hạn',
    description: 'Vy phối hợp Ly, Dy và Uy.',
    instruction: 'Rà soát công nợ và cơ hội bán hàng.',
    starterKind: 'morning_executive_brief',
    scheduleKind: 'weekdays',
    scheduleCron: '0 8 * * 1-5',
    timezone: 'Asia/Ho_Chi_Minh',
    coworkerPlan: [
      { stepKey: 'vy_today', coworkerKey: 'gm', domainRead: 'today_summary', actionKind: 'none' },
      { stepKey: 'ly_finance', coworkerKey: 'finance', domainRead: 'finance_overview', actionKind: 'none' },
      { stepKey: 'dy_sales', coworkerKey: 'sales', domainRead: 'crm_sales_week', actionKind: 'none' },
      { stepKey: 'uy_social', coworkerKey: 'marketing', domainRead: 'social_summary', actionKind: 'none' },
    ],
    unhiredPolicy: 'deterministic_fallback',
    maxProposalsPerRun: 15,
    status: 'active',
    haltReason: null,
    nextRunAt: '2026-12-29T01:00:00Z',
    lastRunAt: '2026-12-28T01:00:00Z',
    lastRunStatus: 'waiting_approval',
    createdBy: 'user-1',
    createdAt: '2026-12-27T01:00:00Z',
    updatedAt: '2026-12-28T01:00:00Z',
    ...overrides,
  };
}

function makeRun(overrides: Partial<VyRoutineRunView> = {}): VyRoutineRunView {
  return {
    id: RUN_ID,
    routineId: '11111111-1111-4111-8111-111111111111',
    routineName: 'Tổng hợp sáng & kiểm tra quá hạn',
    ownerUserId: 'user-1',
    triggerKind: 'scheduled',
    triggeredByUserId: null,
    scheduledFor: '2026-12-28T01:00:00Z',
    executionMode: 'open_core_metered_ai',
    executionOwner: 'worker',
    sourceScope: 'org',
    privateRead: false,
    status: 'waiting_approval',
    attemptCount: 1,
    leaseExpiresAt: null,
    startedAt: '2026-12-28T01:00:01Z',
    finishedAt: '2026-12-28T01:00:12Z',
    wakeDeadlineAt: null,
    tainted: true,
    summary: 'Đã phát hiện 2 đề xuất duyệt nhanh và 2 đề xuất cần xem riêng.',
    deterministicCounts: {},
    aiRunId: null,
    aiTokensUsed: 520,
    aiCostMicrousd: '9000',
    linkedTaskId: null,
    externalGrantId: null,
    externalWakeDeliveryId: null,
    errorCode: null,
    createdAt: '2026-12-28T01:00:00Z',
    updatedAt: '2026-12-28T01:00:12Z',
    ...overrides,
  };
}

describe('Live coworker readiness helpers (#13563)', () => {
  it('resolves live readiness states and semantic badge variants across all 6 states', () => {
    const live: CoworkerReadinessItem[] = [
      { coworkerKey: 'gm', displayName: 'Vy', state: 'active_ready', externalAgentProvisioned: true, externalGrantReady: true, wakeBound: true },
      { coworkerKey: 'finance', displayName: 'Ly', state: 'provisioning', externalAgentProvisioned: true, externalGrantReady: false, wakeBound: false },
      { coworkerKey: 'sales', displayName: 'Dy', state: 'billing_disabled', externalAgentProvisioned: false, externalGrantReady: false, wakeBound: false },
      { coworkerKey: 'marketing', displayName: 'Uy', state: 'app_disabled', externalAgentProvisioned: false, externalGrantReady: false, wakeBound: false },
    ];

    expect(resolveLiveCoworkerReadinessState('gm', live, [], true)).toBe('active_ready');
    expect(resolveLiveCoworkerReadinessState('finance', live, [], true)).toBe('provisioning');
    expect(resolveLiveCoworkerReadinessState('sales', live, [], true)).toBe('billing_disabled');
    expect(resolveLiveCoworkerReadinessState('marketing', live, [], true)).toBe('app_disabled');
    // Partial live readiness list must NOT fall back to empty entitlements and mislabel missing keys as 'unhired'.
    expect(resolveLiveCoworkerReadinessState('sales', [live[0]!], [], true)).toBeNull();
    expect(findUnavailableAddOnCoworkers(['gm', 'finance', 'sales', 'marketing'], live, [], true)).toEqual([
      'finance',
      'sales',
      'marketing',
    ]);

    expect(coworkerReadinessBadgeVariant('active_ready')).toBe('success');
    expect(coworkerReadinessBadgeVariant('provisioning')).toBe('warning');
    expect(coworkerReadinessBadgeVariant('unhired')).toBe('outline');
    expect(coworkerReadinessBadgeVariant('billing_disabled')).toBe('warning');
    expect(coworkerReadinessBadgeVariant('kill_switched')).toBe('destructive');
    expect(coworkerReadinessBadgeVariant('app_disabled')).toBe('secondary');
  });
});

describe('VyRoutineBatchCard & live coworker readiness UI (#13563)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    mockState.qc.clear();
    mockState.routines = [];
    mockState.runs = [];
    mockState.readiness = [
      { coworkerKey: 'gm', displayName: 'Vy', state: 'active_ready', externalAgentProvisioned: true, externalGrantReady: true, wakeBound: true },
      { coworkerKey: 'finance', displayName: 'Ly', state: 'provisioning', externalAgentProvisioned: true, externalGrantReady: false, wakeBound: false },
      { coworkerKey: 'sales', displayName: 'Dy', state: 'billing_disabled', externalAgentProvisioned: false, externalGrantReady: false, wakeBound: false },
      { coworkerKey: 'marketing', displayName: 'Uy', state: 'app_disabled', externalAgentProvisioned: false, externalGrantReady: false, wakeBound: false },
    ];
    mockState.runProposals = makeGroupedProposals();
    mockState.inboxDetailById = {};
    mockState.runProposalsFetchCount = 0;
    mockState.approveRunBatchHandler.mockReset();
    mockState.rejectRunBatchHandler.mockReset();
    mockState.inboxApproveHandler.mockReset();
    mockState.inboxRejectHandler.mockReset();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function flush(ticks = 8): Promise<void> {
    for (let i = 0; i < ticks; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function mountNode(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    setActiveLocale(locale);
    domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>{node}</I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    return container;
  }

  it('approves batchEligibleItems in 1 click and triggers StepUpDialog once on R3 STEP_UP_REQUIRED before retrying', async () => {
    mockState.approveRunBatchHandler
      .mockRejectedValueOnce(Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce({
        runId: RUN_ID,
        results: [
          { id: PROPOSAL_BATCH_1, outcome: 'approved', voucherId: 'v-1' },
          { id: PROPOSAL_BATCH_2, outcome: 'approved' },
        ],
      });
    const onSettled = vi.fn();

    const container = await mountNode(
      <VyRoutineBatchCard
        runId={RUN_ID}
        slug="test-org"
        canReject={true}
        coworkerNames={COWORKER_ROSTER}
        onSettled={onSettled}
      />,
    );

    const approveBtn = container.querySelector(`[data-testid="vy-batch-approve-btn-${RUN_ID}"]`)!;
    expect(approveBtn.textContent).toBe('Duyệt nhanh 2 đề xuất');

    // First click hits STEP_UP_REQUIRED -> opens StepUpDialog once (never displays raw error).
    await act(async () => {
      clickNode(approveBtn);
    });
    await flush();

    expect(mockState.approveRunBatchHandler).toHaveBeenCalledTimes(1);
    expect(mockState.approveRunBatchHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        items: [
          { id: PROPOSAL_BATCH_1, revision: 2 },
          { id: PROPOSAL_BATCH_2, revision: 3 },
        ],
        idempotencyKey: expect.any(String),
      }),
    );
    expect(container.querySelector('[data-testid="mock-step-up-dialog"]')).not.toBeNull();
    expect(container.querySelector(`[data-testid="vy-batch-error-${RUN_ID}"]`)).toBeNull();

    // Completing MFA retries approveRunBatch automatically and settles cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-step-up-verify"]')!);
    });
    await flush();

    expect(mockState.approveRunBatchHandler).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="mock-step-up-dialog"]')).toBeNull();
    expect(container.querySelector(`[data-testid="vy-batch-outcome-${RUN_ID}"]`)?.textContent).toContain(
      'Đã duyệt thành công 2 đề xuất.',
    );
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('displays partial-refusal outcomes clearly for BULK_NOT_ALLOWED and FOUR_EYES_REQUIRED', async () => {
    mockState.approveRunBatchHandler.mockResolvedValueOnce({
      runId: RUN_ID,
      results: [
        { id: PROPOSAL_BATCH_1, outcome: 'approved' },
        { id: PROPOSAL_BATCH_2, outcome: 'refused', code: 'BULK_NOT_ALLOWED', rule: null },
      ],
    });

    const container = await mountNode(
      <VyRoutineBatchCard runId={RUN_ID} slug="test-org" canReject={true} coworkerNames={COWORKER_ROSTER} />,
    );

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-approve-btn-${RUN_ID}"]`)!);
    });
    await flush();

    const outcome = container.querySelector(`[data-testid="vy-batch-outcome-${RUN_ID}"]`)!;
    expect(outcome.textContent).toContain('Đã duyệt 1 đề xuất, 1 mục không thể duyệt tự động.');
    const refusedRow = container.querySelector(`[data-testid="vy-batch-refused-item-${PROPOSAL_BATCH_2}"]`)!;
    expect(refusedRow.textContent).toContain('Gia hạn hợp đồng định kỳ DEF');
    expect(refusedRow.textContent).toContain('BULK_NOT_ALLOWED');
    expect(refusedRow.textContent).toContain('bắt buộc xem và duyệt riêng từng mục');
  });

  it('rejects batch with reason and per-item revisions, and surfaces STALE_REVISION with refresh button', async () => {
    mockState.rejectRunBatchHandler.mockResolvedValueOnce({
      runId: RUN_ID,
      results: [
        { id: PROPOSAL_BATCH_1, outcome: 'rejected' },
        { id: PROPOSAL_BATCH_2, outcome: 'refused', code: 'STALE_REVISION', rule: null },
      ],
    });

    const container = await mountNode(
      <VyRoutineBatchCard runId={RUN_ID} slug="test-org" canReject={true} coworkerNames={COWORKER_ROSTER} />,
    );

    // Open inline reject reason form and submit.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-reject-btn-${RUN_ID}"]`)!);
    });
    const reasonInput = container.querySelector(`[data-testid="vy-batch-reject-reason-${RUN_ID}"]`)!;
    await act(async () => {
      typeInput(reasonInput, 'Số liệu cần kiểm tra lại');
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-reject-confirm-${RUN_ID}"]`)!);
    });
    await flush();

    expect(mockState.rejectRunBatchHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        reason: 'Số liệu cần kiểm tra lại',
        items: [
          { id: PROPOSAL_BATCH_1, revision: 2 },
          { id: PROPOSAL_BATCH_2, revision: 3 },
        ],
        idempotencyKey: expect.any(String),
      }),
    );

    // STALE_REVISION shows explicit stale banner + refresh button.
    expect(container.querySelector(`[data-testid="vy-batch-stale-notice-${RUN_ID}"]`)).not.toBeNull();
    const fetchCountBefore = mockState.runProposalsFetchCount;
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-refresh-stale-${RUN_ID}"]`)!);
    });
    await flush();
    expect(mockState.runProposalsFetchCount).toBeGreaterThan(fetchCountBefore);
  });

  it('keeps singleReviewItems separate with inline preview, 1-tap Duyệt/Từ chối, and four-eyes guard', async () => {
    mockState.inboxApproveHandler
      .mockRejectedValueOnce(Object.assign(new Error('Step-up required'), { code: 'STEP_UP_REQUIRED' }))
      .mockResolvedValueOnce({});
    mockState.inboxRejectHandler.mockResolvedValueOnce({ ok: true });

    const container = await mountNode(
      <VyRoutineBatchCard runId={RUN_ID} slug="test-org" canReject={true} coworkerNames={COWORKER_ROSTER} />,
    );

    // Single-review section sits underneath batch-eligible section and never mixes items into batch approve.
    const singleSection = container.querySelector(`[data-testid="vy-batch-single-section-${RUN_ID}"]`)!;
    expect(singleSection.textContent).toContain('Cần xem & duyệt từng mục (2)');
    expect(container.querySelector(`[data-testid="vy-single-only-badge-${PROPOSAL_SINGLE_1}"]`)).not.toBeNull();
    expect(container.querySelector(`[data-testid="vy-single-anomaly-badge-${PROPOSAL_SINGLE_1}"]`)).not.toBeNull();

    // Four-eyes item hides Duyệt button and shows clear explanation.
    expect(container.querySelector(`[data-testid="vy-single-approve-btn-${PROPOSAL_SINGLE_FOUR_EYES}"]`)).toBeNull();
    expect(
      container.querySelector(`[data-testid="vy-single-ineligible-${PROPOSAL_SINGLE_FOUR_EYES}"]`)?.textContent,
    ).toContain('nguyên tắc bốn mắt');

    // 1-tap Duyệt on singleReviewItem calls kernel.proposal.approve (and handles StepUpDialog).
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-single-approve-btn-${PROPOSAL_SINGLE_1}"]`)!);
    });
    await flush();
    expect(container.querySelector('[data-testid="mock-step-up-dialog"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-step-up-verify"]')!);
    });
    await flush();
    expect(mockState.inboxApproveHandler).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: PROPOSAL_SINGLE_1,
        revision: 1,
        idempotencyKey: expect.any(String),
      }),
    );

    // 1-tap Từ chối on singleReviewItem calls kernel.proposal.reject with reason.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-single-reject-btn-${PROPOSAL_SINGLE_FOUR_EYES}"]`)!);
    });
    await act(async () => {
      typeInput(
        container.querySelector(`[data-testid="vy-single-reject-reason-${PROPOSAL_SINGLE_FOUR_EYES}"]`)!,
        'Chờ hóa đơn gốc',
      );
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-single-reject-confirm-${PROPOSAL_SINGLE_FOUR_EYES}"]`)!);
    });
    await flush();
    expect(mockState.inboxRejectHandler).toHaveBeenCalledWith({
      id: PROPOSAL_SINGLE_FOUR_EYES,
      reason: 'Chờ hóa đơn gốc',
    });

    // Decided section shows already-decided proposal with link.
    expect(container.querySelector(`[data-testid="vy-decided-proposal-${PROPOSAL_DECIDED_1}"]`)?.textContent).toContain(
      'Đã duyệt',
    );
  });

  it('wires live coworker readiness badges (all states + owner/admin /$slug/agents gate) and waiting_approval batch card inside VyRoutinesPanel', async () => {
    mockState.routines = [makeRoutine()];
    mockState.runs = [makeRun()];
    mockState.readiness = [
      { coworkerKey: 'gm', displayName: 'Vy', state: 'active_ready', externalAgentProvisioned: true, externalGrantReady: true, wakeBound: true },
      { coworkerKey: 'finance', displayName: 'Ly', state: 'provisioning', externalAgentProvisioned: true, externalGrantReady: false, wakeBound: false },
      { coworkerKey: 'sales', displayName: 'Dy', state: 'kill_switched', externalAgentProvisioned: true, externalGrantReady: true, wakeBound: true },
      { coworkerKey: 'marketing', displayName: 'Uy', state: 'app_disabled', externalAgentProvisioned: false, externalGrantReady: false, wakeBound: false },
    ];

    // 1. Owner/admin view sees live readiness pills across strip, routine row, starters, /$slug/agents links, and batch card.
    const ownerContainer = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        currentUserId="user-1"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={true}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
    );

    expect(ownerContainer.querySelector('[data-testid="vy-coworker-readiness-pill-gm"]')?.textContent).toBe('Vy · Sẵn sàng');
    expect(ownerContainer.querySelector('[data-testid="vy-coworker-readiness-pill-finance"]')?.textContent).toBe(
      'Ly · Đang khởi tạo',
    );
    expect(ownerContainer.querySelector('[data-testid="vy-coworker-readiness-pill-sales"]')?.textContent).toBe(
      'Dy · Tạm khóa (AI)',
    );
    expect(ownerContainer.querySelector('[data-testid="vy-coworker-readiness-pill-marketing"]')?.textContent).toBe(
      'Uy · Tắt ứng dụng',
    );
    expect(ownerContainer.querySelector('[data-testid="vy-coworker-readiness-manage-link"]')?.getAttribute('href')).toBe(
      '/test-org/agents',
    );

    // Routine row carries live coworker readiness badges & owner-only /agents link.
    expect(
      ownerContainer.querySelector('[data-testid="vy-routine-coworker-11111111-1111-4111-8111-111111111111-sales"]')?.getAttribute('data-readiness-state'),
    ).toBe('kill_switched');
    expect(
      ownerContainer.querySelector('[data-testid="vy-routine-activate-agents-11111111-1111-4111-8111-111111111111"]')?.getAttribute('href'),
    ).toBe('/test-org/agents');

    // Starter gallery reflects live readiness pills.
    expect(
      ownerContainer.querySelector('[data-testid="vy-starter-coworker-weekly_content_campaign_pace-marketing"]')?.textContent,
    ).toBe('Uy · Tắt ứng dụng');

    // Waiting-approval run directly renders the 1-click Routine Batch Approval Card!
    expect(ownerContainer.querySelector(`[data-testid="vy-routine-batch-card-${RUN_ID}"]`)).not.toBeNull();
    expect(ownerContainer.querySelector(`[data-testid="vy-batch-approve-btn-${RUN_ID}"]`)?.textContent).toBe(
      'Duyệt nhanh 2 đề xuất',
    );

    // Hard DESIGN.md 1.1 check: zero "Hỏi Ly/Dy/Uy" buttons anywhere.
    const ownerText = ownerContainer.textContent || '';
    expect(ownerText).not.toContain('Hỏi Ly');
    expect(ownerText).not.toContain('Hỏi Dy');
    expect(ownerText).not.toContain('Hỏi Uy');

    await domHarness.teardownScopedDom();

    // 2. Non-admin member sees all live readiness badges in English locale too, with ZERO /$slug/agents links.
    const memberContainer = await mountNode(
      <VyRoutinesPanel
        orgId="org-1"
        slug="test-org"
        currentUserId="user-2"
        canUseVy={true}
        canMutateRoutines={true}
        canManageCoworkers={false}
        coworkerNames={COWORKER_ROSTER}
        onBackToChat={vi.fn()}
        onInspectRoutineRun={vi.fn()}
      />,
      'en',
    );

    expect(memberContainer.querySelector('[data-testid="vy-coworker-readiness-pill-gm"]')?.textContent).toBe('Vy · Ready');
    expect(memberContainer.querySelector('[data-testid="vy-coworker-readiness-manage-link"]')).toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-routine-activate-agents-11111111-1111-4111-8111-111111111111"]')).toBeNull();
    expect(memberContainer.querySelector('[data-testid="vy-starter-activate-agents-weekly_pipeline_stale_deals"]')).toBeNull();
    expect(memberContainer.querySelector(`[data-testid="vy-batch-approve-btn-${RUN_ID}"]`)?.textContent).toBe(
      'Approve 2 proposals in 1 click',
    );
  });

  it('enforces per-item unverified signature confirmation, gates reject strictly on canReject, and requires inline preview for outbound single-review items', async () => {
    const outboundId = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
    mockState.runProposals = makeGroupedProposals({
      batchEligibleItems: [
        makeProposalItem({ id: PROPOSAL_BATCH_1, revision: 2, signatureStatus: 'unverified' }),
        makeProposalItem({ id: PROPOSAL_BATCH_2, revision: 3, signatureStatus: 'unverified', title: 'Hóa đơn 2' }),
      ],
      singleReviewItems: [
        makeProposalItem({
          id: outboundId,
          revision: 1,
          command: 'kernel.conversation.reply_approved',
          title: 'Gửi tin nhắn chăm sóc khách hàng',
          total: null,
          sellerName: null,
          issueDate: null,
          isSingleApprovalOnly: true,
          canApprove: true,
        }),
      ],
      decidedItems: [],
    });
    mockState.inboxDetailById[outboundId] = {
      id: outboundId,
      engage: {
        about: [{ label: 'Người nhận', value: 'Nguyễn Văn A' }],
        fields: [{ key: 'Nội dung', value: 'Xin chào anh A, nhắc lịch thanh toán tuần này.' }],
      },
    };
    mockState.approveRunBatchHandler.mockResolvedValueOnce({
      runId: RUN_ID,
      results: [
        { id: PROPOSAL_BATCH_1, outcome: 'approved' },
        { id: PROPOSAL_BATCH_2, outcome: 'approved' },
      ],
    });
    mockState.inboxApproveHandler.mockResolvedValueOnce({});

    const container = await mountNode(
      <VyRoutineBatchCard
        runId={RUN_ID}
        slug="test-org"
        canReject={false}
        coworkerNames={COWORKER_ROSTER}
      />,
    );

    // 1. Batch approve stays disabled until BOTH unverified items are individually acknowledged.
    const batchBtn = container.querySelector(`[data-testid="vy-batch-approve-btn-${RUN_ID}"]`)!;
    expect(batchBtn.disabled).toBe(true);

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-item-signature-confirm-${PROPOSAL_BATCH_1}"]`)!);
    });
    expect(batchBtn.disabled).toBe(true);

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-batch-item-signature-confirm-${PROPOSAL_BATCH_2}"]`)!);
    });
    expect(batchBtn.disabled).toBe(false);

    // 2. canReject={false} hides single-item reject button even when item.canApprove is true.
    expect(container.querySelector(`[data-testid="vy-single-reject-btn-${outboundId}"]`)).toBeNull();

    // 3. Outbound single-review item without inline summary disables Approve until Quick preview loads content.
    const singleApproveBtn = container.querySelector(`[data-testid="vy-single-approve-btn-${outboundId}"]`)!;
    expect(singleApproveBtn.disabled).toBe(true);
    expect(container.querySelector(`[data-testid="vy-single-preview-required-${outboundId}"]`)).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="vy-single-preview-toggle-${outboundId}"]`)!);
    });
    await flush();

    const previewBody = container.querySelector(`[data-testid="vy-single-preview-body-${outboundId}"]`)!;
    expect(previewBody.textContent).toContain('Nguyễn Văn A');
    expect(previewBody.textContent).toContain('nhắc lịch thanh toán');
    expect(singleApproveBtn.disabled).toBe(false);

    await act(async () => {
      clickNode(singleApproveBtn);
    });
    await flush();
    expect(mockState.inboxApproveHandler).toHaveBeenCalledWith(
      expect.objectContaining({ id: outboundId, revision: 1 }),
    );
  });
});
