// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for VySignOpsDispatchPanel accessibility and truncation indicators (#14029):
// - Result card exposes role="status" and aria-live="polite" for screen reader announcements.
// - Truncation note renders when installments.truncated is true.
// - Zero "Hỏi " buttons appear anywhere in the panel (DESIGN.md 1.1).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignVyOpsDispatchResult } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  dispatchCalls: [] as Array<Record<string, unknown>>,
  dispatchHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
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
      [key: string]: unknown;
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'sign' && path[1] === 'vyOps' && path[2] === 'readiness') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    coworkerKey: 'gm',
                    appEnabled: true,
                    aiStopped: false,
                    aiBudgetSpent: false,
                    supportedPacks: [
                      'renewal_and_expiry_pack',
                      'post_seal_handoff_pack',
                      'stuck_signers_and_installments_pack',
                      'obligations_and_milestones_pack',
                      'bulk_velocity_and_deposit_health_pack',
                    ],
                    actionHintVi: 'Sẵn sàng',
                    actionHintEn: 'Ready',
                  }),
              };
            }
            return { queryKey: path, queryFn: () => Promise.resolve({}) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown) => void }) => ({
            mutationFn: async (vars: Record<string, unknown>) => {
              mockState.dispatchCalls.push(vars);
              return await mockState.dispatchHandler(vars);
            },
            onSuccess: opts?.onSuccess,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VySignOpsDispatchPanel } = await import('../src/components/vy/vy-sign-ops-dispatch-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const truncatedInstallmentsResult: SignVyOpsDispatchResult = {
  kind: 'stuck_signers_and_installments_pack',
  asOf: '2026-12-30',
  pack: {
    kind: 'stuck_signers_and_installments_pack',
    windowDays: 30,
    horizonDays: 30,
    pulse: {
      sentCount: 2,
      completedCount: 1,
      conversionRatePct: '50',
      medianTurnaroundHours: '2',
      avgTurnaroundHours: '2',
      stuckViewed48hCount: 0,
      stuckHoursMax: null,
      truncated: false,
    },
    installments: {
      overdueCount: 9,
      dueSoon7dCount: 0,
      dueInHorizonCount: 0,
      autoRemindEnabledCount: 0,
      totalsByCurrency: [
        { currency: 'AUD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'CAD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'CHF', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'EUR', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'GBP', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'JPY', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'SGD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'USD', overdueTotal: '100', dueSoon7dTotal: '0' },
      ],
      truncated: true,
    },
  },
  draftTasks: [],
  stagedTaskIds: [],
  summaryVi: 'Người ký kẹt & đợt thanh toán (30 ngày): 1/2 hoàn tất (50%), 0 kẹt, 9 quá hạn.',
  summaryEn: 'Stuck signers & installments (30d): 1/2 completed (50%), 0 stuck, 9 overdue.',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: false,
  requiresHumanApproval: true,
  autoSent: 0,
  autoSigned: 0,
  tokensMinted: 0,
};

describe('VySignOpsDispatchPanel accessibility (#14029)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    mockState.qc.clear();
    mockState.dispatchCalls = [];
    mockState.dispatchHandler.mockReset();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  it('announces pack results via an always-mounted live region and toggles truncation note', async () => {
    mockState.dispatchHandler
      .mockResolvedValueOnce(truncatedInstallmentsResult)
      .mockResolvedValueOnce({
        ...truncatedInstallmentsResult,
        pack:
          truncatedInstallmentsResult.pack.kind === 'stuck_signers_and_installments_pack'
            ? {
                ...truncatedInstallmentsResult.pack,
                installments: {
                  ...truncatedInstallmentsResult.pack.installments,
                  truncated: false,
                },
              }
            : truncatedInstallmentsResult.pack,
      });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Live region must exist and be empty BEFORE dispatch so screen readers announce the first update.
    const announcement = container.querySelector('[data-testid="vy-sign-ops-result-announcement"]')!;
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.getAttribute('aria-live')).toBe('polite');
    expect(announcement.textContent).toBe('');
    expect(container.querySelector('[data-testid="vy-sign-ops-result"]')).toBeNull();

    const runBtn = container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!;
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(container.querySelector('[data-testid="vy-sign-ops-pack-obligations_and_milestones_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-bulk_velocity_and_deposit_health_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-result"]')).not.toBeNull();
    expect(announcement.textContent).toContain(truncatedInstallmentsResult.summaryVi);
    expect(announcement.textContent).toContain('lược bỏ');
    expect(container.querySelector('[data-testid="vy-sign-ops-truncated-note"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Hỏi ');

    // Second run with truncated: false suppresses the truncation note in both card and announcement.
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-sign-ops-truncated-note"]')).toBeNull();
    expect(announcement.textContent).toContain(truncatedInstallmentsResult.summaryVi);
    expect(announcement.textContent).not.toContain('lược bỏ');
  });
});
