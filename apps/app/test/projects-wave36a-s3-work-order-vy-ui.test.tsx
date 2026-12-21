// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 36A Slice 3 (#11108):
// Metered @Vy Subcontractor Brief Drafter & Pre-Acceptance Delivery Auditor UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectWorkOrderAuditSubmissionResult,
  ProjectWorkOrderDraftBriefPayload,
  ProjectWorkOrderDraftBriefResult,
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

const { WorkOrderVyAuditPanel, WorkOrderVyBriefButton } = await import(
  '../src/components/projects/work-order-vy-audit-panel.tsx'
);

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
});
