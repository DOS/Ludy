// SPDX-License-Identifier: AGPL-3.0-only
// SSR rendering tests for VyLyDispatchPanel inside Vy workspace (Wave 40-1, #13966).
// Confirms DESIGN.md 1.1 compliance (zero "Hoi Ly" / "Ask Ly" buttons, no Ly chat drawer),
// all 12 packs selectable, unhired/disabled /agents gating, kill-switch notice, and zero em dashes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VY_LY_DISPATCH_KINDS,
  type VyLyDispatchRpcOutcome,
  type VyLyReadinessResult,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const apiState = vi.hoisted(() => ({
  current: null as unknown as QueryClient,
  dispatchHandler: vi.fn<(...args: unknown[]) => Promise<VyLyDispatchRpcOutcome>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to?: string; [k: string]: unknown }) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.current = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => {
              if (path[0] === 'financeVyLy' && path[1] === 'readiness') {
                return Promise.resolve(ACTIVE_READINESS);
              }
              if (path[0] === 'bookEntities' && path[1] === 'list') {
                return Promise.resolve([]);
              }
              return Promise.reject(new Error('not fetched in SSR test'));
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            mutationKey: path,
            mutationFn: (vars: unknown) => apiState.dispatchHandler(vars),
            ...opts,
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    clientForOrg: () => ({}),
    queryClient: apiState.current,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VyLyDispatchPanel } = await import('../src/components/vy/vy-ly-dispatch-panel.tsx');

function renderPanel(
  locale: 'vi' | 'en',
  opts: {
    defaultOpen?: boolean;
    canManageCoworkers?: boolean;
    isAdminOrOwner?: boolean;
    readiness?: VyLyReadinessResult;
  } = {},
): string {
  const qc = apiState.current;
  qc.clear();
  if (opts.readiness) {
    qc.setQueryData(['financeVyLy', 'readiness', {}], opts.readiness);
  }
  qc.setQueryData(['bookEntities', 'list'], []);
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <I18nProvider>
          <VyLyDispatchPanel
            orgId="11111111-1111-4111-8111-111111111111"
            slug="acme"
            canManageCoworkers={opts.canManageCoworkers ?? true}
            isAdminOrOwner={opts.isAdminOrOwner}
            defaultOpen={opts.defaultOpen}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

const ACTIVE_READINESS: VyLyReadinessResult = {
  coworkerKey: 'finance',
  readiness: 'active',
  appEnabled: true,
  billingEntitled: true,
  killSwitched: false,
  actionHintVi: 'Ly san sang',
  actionHintEn: 'Ly is ready',
  readTools: ['ly_month_close'],
};

describe('VyLyDispatchPanel (#13966)', () => {
  it('renders a collapsed 44px phone-accessible trigger inside Vy with zero Ask Ly buttons', () => {
    const html = renderPanel('vi', { defaultOpen: false });
    expect(html).toContain('data-testid="vy-ly-dispatch-trigger"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
    expect(html).not.toContain('\u2014');
  });

  it('lists all 12 draft-only packs with safety note and zero em dashes in VI and EN', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = renderPanel(locale, {
        defaultOpen: true,
        readiness: ACTIVE_READINESS,
      });
      expect(html).toContain('data-testid="vy-ly-dispatch-form"');
      for (const kind of VY_LY_DISPATCH_KINDS) {
        expect(html, `${locale} missing ${kind}`).toContain(`value="${kind}"`);
      }
      expect(html).not.toMatch(/Hỏi Ly|Ask Ly/i);
      expect(html).not.toContain('\u2014');
      expect(html).toContain('R3');
    }
  });

  it('shows kill-switch notice when finance AI kill switch is active', () => {
    const html = renderPanel('en', {
      defaultOpen: true,
      readiness: { ...ACTIVE_READINESS, killSwitched: true },
    });
    expect(html).toContain('data-testid="vy-ly-dispatch-kill-switch"');
    expect(html).toContain('kill switch');
  });

  it('gates /agents activation link to owner/admin when Ly is unhired or disabled', () => {
    const unhiredAdmin = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: true,
      readiness: {
        ...ACTIVE_READINESS,
        readiness: 'unhired',
        billingEntitled: false,
        readTools: [],
      },
    });
    expect(unhiredAdmin).toContain('data-testid="vy-ly-dispatch-unhired"');
    expect(unhiredAdmin).toContain('/$slug/agents');

    const unhiredNonAdmin = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: false,
      readiness: {
        ...ACTIVE_READINESS,
        readiness: 'disabled',
        appEnabled: false,
        readTools: [],
      },
    });
    expect(unhiredNonAdmin).toContain('data-testid="vy-ly-dispatch-disabled"');
    expect(unhiredNonAdmin).not.toContain('/$slug/agents');
  });

  it('limits non-admin finance.vat.file members to month_end_close_pack only', () => {
    const html = renderPanel('vi', {
      defaultOpen: true,
      canManageCoworkers: false,
      isAdminOrOwner: false,
      readiness: ACTIVE_READINESS,
    });
    expect(html).toContain('value="month_end_close_pack"');
    expect(html).not.toContain('value="ar_reminder_drafts"');
    expect(html).not.toContain('value="ap_payout_batch_draft"');
  });
});

type DispatchedOutcome = Extract<VyLyDispatchRpcOutcome, { dispatched: true }>;

function makeDispatchOutcome(
  status: DispatchedOutcome['status'],
  overrides: Omit<Partial<DispatchedOutcome>, 'status' | 'dispatched' | 'result'> = {},
  resultOverrides: Partial<DispatchedOutcome['result']> = {},
): DispatchedOutcome {
  return {
    status,
    dispatched: true,
    ai: overrides.ai ?? 'off',
    killSwitched: overrides.killSwitched ?? false,
    rationale: overrides.rationale ?? 'Test rationale',
    tainted: overrides.tainted ?? false,
    readResults: overrides.readResults ?? [],
    ...(overrides.cashRiskNote !== undefined ? { cashRiskNote: overrides.cashRiskNote } : {}),
    ...(overrides.taxRiskExplanationNote !== undefined
      ? { taxRiskExplanationNote: overrides.taxRiskExplanationNote }
      : {}),
    result: {
      kind: 'month_end_close_pack',
      status,
      legalEntityId: '22222222-2222-4222-8222-222222222222',
      idempotencyKey: 'test-dispatch-key-01',
      packKey: null,
      currency: 'VND',
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: overrides.tainted ?? false,
      ...resultOverrides,
    },
  };
}

describe('VyLyDispatchPanel batch failures and review badges (#14077)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    apiState.current.clear();
    apiState.dispatchHandler.mockReset();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
    setActiveLocale('vi');
  });

  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  async function submitWithOutcome(
    locale: 'vi' | 'en',
    outcome: VyLyDispatchRpcOutcome,
  ): Promise<FakeDomNode> {
    setActiveLocale(locale);
    apiState.current.setQueryData(['financeVyLy', 'readiness', {}], ACTIVE_READINESS);
    apiState.current.setQueryData(['bookEntities', 'list'], []);
    apiState.dispatchHandler.mockResolvedValueOnce(outcome);

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={apiState.current}>
          <I18nProvider>
            <VyLyDispatchPanel
              orgId="11111111-1111-4111-8111-111111111111"
              slug="acme"
              canManageCoworkers
              defaultOpen
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const form = container.querySelector('[data-testid="vy-ly-dispatch-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    return container;
  }

  it('surfaces failedCount instead of empty state when batch execution fails completely', async () => {
    const container = await submitWithOutcome(
      'vi',
      makeDispatchOutcome('empty', { ai: 'off', tainted: true }, { failedCount: 3 }),
    );
    const outcome = container.querySelector('[data-testid="vy-ly-dispatch-outcome"]')!;
    const failedNote = container.querySelector('[data-testid="vy-ly-dispatch-failed-note"]')!;
    expect(outcome.getAttribute('role')).toBe('alert');
    expect(failedNote.getAttribute('role')).toBeNull();
    expect(failedNote.textContent).toContain('3');
    expect(container.querySelector('[data-testid="vy-ly-dispatch-empty-note"]')).toBeNull();
    expect(outcome.textContent).toContain('Lỗi tạo lô');
    expect(outcome.textContent).not.toContain('Chưa có dữ liệu');
    expect(container.querySelector('[data-testid="vy-ly-dispatch-deterministic-review-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-ai-review-badge"]')).toBeNull();
  });

  it('shows partial failure count, AI review badge, and rotates idempotencyKey for retry', async () => {
    const container = await submitWithOutcome(
      'en',
      makeDispatchOutcome(
        'prepared',
        { ai: 'used', tainted: true },
        { itemCount: 2, failedCount: 1, totalAmount: '5000000' },
      ),
    );
    const outcome = container.querySelector('[data-testid="vy-ly-dispatch-outcome"]')!;
    const failedNote = container.querySelector('[data-testid="vy-ly-dispatch-failed-note"]')!;
    expect(outcome.getAttribute('role')).toBe('alert');
    expect(failedNote.getAttribute('role')).toBeNull();
    expect(failedNote.textContent).toContain('1 item failed');
    expect(container.querySelector('[data-testid="vy-ly-dispatch-ai-review-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-deterministic-review-badge"]')).toBeNull();

    // Retrying immediately after a partial failure must use a fresh idempotencyKey so Runtime.execute re-runs.
    const firstKey = (apiState.dispatchHandler.mock.calls[0]?.[0] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    apiState.dispatchHandler.mockResolvedValueOnce(
      makeDispatchOutcome('prepared', { ai: 'used', tainted: true }, { itemCount: 1, failedCount: 0 }),
    );
    const form = container.querySelector('[data-testid="vy-ly-dispatch-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();
    const secondKey = (apiState.dispatchHandler.mock.calls[1]?.[0] as { idempotencyKey?: string } | undefined)
      ?.idempotencyKey;
    expect(firstKey).toBeTruthy();
    expect(secondKey).toBeTruthy();
    expect(secondKey).not.toBe(firstKey);
  });

  it('treats tainted outcome with AI note as AI-generated review even when planner ai is off', async () => {
    const container = await submitWithOutcome(
      'en',
      makeDispatchOutcome(
        'prepared',
        { ai: 'off', tainted: true, cashRiskNote: 'Watch cash buffer' },
        { itemCount: 1, failedCount: 0 },
      ),
    );
    expect(container.querySelector('[data-testid="vy-ly-dispatch-ai-review-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-deterministic-review-badge"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-failed-note"]')).toBeNull();
  });

  it('keeps empty state note when failedCount is 0', async () => {
    const container = await submitWithOutcome(
      'en',
      makeDispatchOutcome('empty', { ai: 'off', tainted: false }, { failedCount: 0 }),
    );
    expect(container.querySelector('[data-testid="vy-ly-dispatch-empty-note"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-failed-note"]')).toBeNull();
    expect(container.querySelector('[data-testid="vy-ly-dispatch-outcome"]')!.getAttribute('role')).toBe('status');
    expect(container.querySelector('[data-testid="vy-ly-dispatch-outcome"]')!.textContent).toContain('No data');
  });
});
