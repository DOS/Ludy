// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for VyHrOpsDispatchPanel free-text idempotency (#14001):
// - Free-text prompt dispatch with stageTasks: true sends a valid idempotencyKey
// - Retrying after a network error reuses the exact same idempotencyKey
// - Changing the prompt text rotates to a fresh idempotencyKey
// - Completing successfully clears the pending key so a subsequent run gets a fresh key
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { zHrVyOpsDispatchKey, type HrVyOpsDispatchResult } from '@ludy/kernel-contract';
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
            if (path[0] === 'hr' && path[1] === 'vyOps' && path[2] === 'readiness') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    coworkerKey: 'gm',
                    appEnabled: true,
                    aiStopped: false,
                    aiBudgetSpent: false,
                    supportedPacks: [
                      'payroll_close_readiness_pack',
                      'probation_contract_renewal_pack',
                      'onboarding_offboarding_gaps_pack',
                      'attendance_approval_triage_pack',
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

const { VyHrOpsDispatchPanel } = await import('../src/components/vy/vy-hr-ops-dispatch-panel.tsx');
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

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

const okResult: HrVyOpsDispatchResult = {
  kind: 'attendance_approval_triage_pack',
  asOf: '2026-12-30',
  legalEntityId: null,
  pack: {
    kind: 'attendance_approval_triage_pack',
    totalPending: 1,
    counts: {
      leave: 1,
      overtime: 0,
      attendanceCorrection: 0,
      shiftSwap: 0,
      businessTrip: 0,
      profileChange: 0,
      employmentLetter: 0,
    },
  },
  draftTasks: [],
  stagedTaskIds: [],
  summaryVi: 'Tổng 1 đơn chờ duyệt.',
  summaryEn: '1 pending approval.',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: false,
  requiresHumanApproval: true,
  autoApproved: 0,
  autoTerminated: 0,
  outboundSendsCreated: 0,
};

describe('VyHrOpsDispatchPanel idempotency (#14001)', () => {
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

  it('reuses the same idempotencyKey when retrying a failed free-text stageTasks prompt and rotates after edit or success', async () => {
    mockState.dispatchHandler
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce(okResult)
      .mockRejectedValueOnce(new Error('Transient failure'))
      .mockResolvedValue(okResult);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VyHrOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const input = container.querySelector('[data-testid="vy-hr-ops-task-input"]')!;
    const checkbox = container.querySelector('[data-testid="vy-hr-ops-stage-tasks"]')!;
    const form = container.querySelector('form')!;

    await act(async () => {
      typeInput(input, 'rà soát đơn nghỉ phép chờ duyệt');
      clickNode(checkbox);
    });

    // First attempt fails (simulated network drop).
    await act(async () => {
      submitForm(form);
    });
    await flush();
    // Retry exact same prompt with stageTasks: true -> same idempotencyKey.
    await act(async () => {
      submitForm(form);
    });
    await flush();

    expect(mockState.dispatchCalls).toHaveLength(2);
    const key1 = String(mockState.dispatchCalls[0]!.idempotencyKey ?? '');
    const key2 = String(mockState.dispatchCalls[1]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key1).success).toBe(true);
    expect(mockState.dispatchCalls[0]!.stageTasks).toBe(true);
    expect(key2).toBe(key1);

    // After success, pending key was cleared so a subsequent run gets a fresh key.
    // This 3rd dispatch fails so pendingKeyRef remains populated before we edit the prompt.
    await act(async () => {
      submitForm(form);
    });
    await flush();
    expect(mockState.dispatchCalls).toHaveLength(3);
    const key3 = String(mockState.dispatchCalls[2]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key3).success).toBe(true);
    expect(key3).not.toBe(key1);

    // Changing the prompt while a pending key is cached rotates the key immediately.
    await act(async () => {
      typeInput(input, 'kiểm tra thử việc sắp hết hạn');
    });
    await act(async () => {
      submitForm(form);
    });
    await flush();
    expect(mockState.dispatchCalls).toHaveLength(4);
    const key4 = String(mockState.dispatchCalls[3]!.idempotencyKey ?? '');
    expect(zHrVyOpsDispatchKey.safeParse(key4).success).toBe(true);
    expect(key4).not.toBe(key3);

    // Zero "Hỏi Ly" buttons anywhere in the panel.
    expect(container.textContent).not.toContain('Hỏi Ly');
  });
});
