// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM behavioral tests for MeetingPayPromise (#10300):
// 1. Synchronous Vy ref lock, monotonic reqSeq/epoch fencing across meeting/org/module switches, and terminal AI status invalidation.
// 2. Synchronous pause-write ref lock, disabled NativeSelect while pending, captured party name in mutation context, and epoch + party fencing.
// 3. Stale pickedPartyId, savedNotice, and copy feedback resets across party, org, and proposal updates.
// 4. Scoped useQueryClient() and org/module-epoch-fenced paymentReminders.* invalidations.
// 5. WCAG 2.2 AA accessibility (section aria-labelledby, select aria-describedby, aria-live="polite" status blocks, 44 px mobile buttons).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PayPromiseCheckOutput, PayPromiseVyAnswer } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { setOrgModules } from '../src/lib/org-modules.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c02';
const P1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c11';
const P2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c12';
const P3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4c13';

const PROPOSAL_1 = {
  promisedOn: '2026-12-20',
  citedLine: 'Khách hẹn thanh toán vào ngày 20/12/2026',
  sourceKind: 'decision' as const,
  sourceIndex: 0,
  itemId: null,
};

const PROPOSAL_2 = {
  promisedOn: '2026-12-28',
  citedLine: 'Khách hẹn dời thanh toán sang ngày 28/12/2026',
  sourceKind: 'decision' as const,
  sourceIndex: 0,
  itemId: null,
};

const rpcState = vi.hoisted(() => ({
  moduleClient: null as unknown as QueryClient,
  scopedClient: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'finance'] as string[],
  vyCall: vi.fn<(input: { meetingId: string }) => Promise<PayPromiseVyAnswer>>(),
  pauseSet: vi.fn<
    (input: { partyId: string; pausedUntil?: string | null; keepLongerPausedUntil?: boolean }) => Promise<{
      partyId: string;
      termsDays: number | null;
      effectiveTermsDays: number;
      pausedUntil: string | null;
    }>
  >(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules }),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (value: unknown) => String(value),
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.moduleClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = rpcState.scopedClient?.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: (vars: unknown) => {
              const route = path.join('.');
              if (route === 'paymentReminders.customer.set') {
                return rpcState.pauseSet(
                  vars as { partyId: string; pausedUntil?: string | null; keepLongerPausedUntil?: boolean },
                );
              }
              return Promise.reject(new Error(`unexpected mutation: ${route}`));
            },
            ...opts,
          });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.payPromise.vy') return rpcState.vyCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: rpcState.moduleClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPayPromise } = await import('../src/components/meeting-pay-promise.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected select node');
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function seedMeter(client: QueryClient): void {
  client.setQueryData(['ai', 'meter', { module: 'meetings' }], {
    aiOn: true,
    state: 'ok',
    resetAt: '2027-01-01T00:00:00.000Z',
    percent: 10,
  });
}

function seedCheck(client: QueryClient, output: PayPromiseCheckOutput): void {
  client.setQueryData(['meetings', 'payPromise', 'check', { meetingId: output.meetingId }], output);
}

function seedStatus(client: QueryClient, meetingId: string, enabled = true): void {
  client.setQueryData(['meetings', 'payPromise', 'status', { meetingId }], {
    meetingId,
    enabled,
    reason: enabled ? null : 'off',
  });
}

describe('MeetingPayPromise DOM hardening (#10300)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.moduleClient.clear();
    rpcState.scopedClient?.clear();
    rpcState.vyCall.mockReset();
    rpcState.pauseSet.mockReset();
  });

  const mountedRoots: Root[] = [];
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpcState.modules = ['kernel', 'meetings', 'finance'];
    setOrgModules(null);
    setCurrentOrg('acme');
    rpcState.scopedClient = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
    });
    seedMeter(rpcState.scopedClient);
  });

  afterEach(async () => {
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    setCurrentOrg(null);
    setOrgModules(null);
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.scopedClient}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    return { container, render };
  }

  it('guards Vy trigger with synchronous ref lock, fences stale settlements across A->B->A and org/module switches, and invalidates status on terminal AI errors', async () => {
    const scopedInvalidate = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const moduleInvalidate = vi.spyOn(rpcState.moduleClient, 'invalidateQueries');

    try {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }],
        proposal: null,
      });
      seedCheck(rpcState.scopedClient, {
        meetingId: M2,
        parties: [{ partyId: P2, name: 'Công ty Nam Phương', pausedUntil: null }],
        proposal: null,
      });
      seedStatus(rpcState.scopedClient, M1, true);
      seedStatus(rpcState.scopedClient, M2, true);

      const staleVy = createDeferred<PayPromiseVyAnswer>();
      const timeoutVy = createDeferred<PayPromiseVyAnswer>();
      const budgetVy = createDeferred<PayPromiseVyAnswer>();
      const stoppedVy = createDeferred<PayPromiseVyAnswer>();
      const crossOrgVy = createDeferred<PayPromiseVyAnswer>();
      rpcState.vyCall
        .mockReturnValueOnce(staleVy.promise)
        .mockReturnValueOnce(timeoutVy.promise)
        .mockReturnValueOnce(budgetVy.promise)
        .mockReturnValueOnce(stoppedVy.promise)
        .mockReturnValueOnce(crossOrgVy.promise);

      const { container, render } = mount(<MeetingPayPromise meetingId={M1} />);
      await render();

      // Rapid synchronous double-click before re-render sends only 1 metered Vy request.
      const vyBtn = container.querySelector('[data-testid="meeting-pay-promise-vy"]');
      await act(async () => {
        clickNode(vyBtn);
        clickNode(vyBtn);
        await flushMicrotasks();
      });
      expect(rpcState.vyCall).toHaveBeenCalledTimes(1);

      // A -> B -> A while Vy is in flight: stale M1 answer must be dropped and never promote into PayPromiseCard.
      await render(<MeetingPayPromise meetingId={M2} />);
      await render(<MeetingPayPromise meetingId={M1} />);
      await act(async () => {
        staleVy.resolve({
          state: 'found',
          errorCode: null,
          proposal: PROPOSAL_1,
          parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }],
          dropped: 0,
        });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="meeting-pay-promise"]')).toBeNull();
      expect(container.querySelector('[data-testid="meeting-pay-promise-vy-card"]')).not.toBeNull();

      // Non-terminal AI failure (PAY_PROMISE_TIMEOUT) renders failure message without invalidating status.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-vy"]'));
        timeoutVy.resolve({
          state: 'failed',
          errorCode: 'PAY_PROMISE_TIMEOUT',
          proposal: null,
          parties: [],
          dropped: 0,
        });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="meeting-pay-promise-vy-failed"]')?.textContent).toContain(
        viMessages.meetings.payPromise.codes.PAY_PROMISE_TIMEOUT,
      );
      expect(scopedInvalidate).not.toHaveBeenCalled();

      // Terminal AI error payload (AI_BUDGET_EXHAUSTED) invalidates meetings.payPromise.status on scoped QueryClient only.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-vy"]'));
        budgetVy.resolve({
          state: 'failed',
          errorCode: 'AI_BUDGET_EXHAUSTED',
          proposal: null,
          parties: [],
          dropped: 0,
        });
        await flushMicrotasks();
      });
      expect(scopedInvalidate).toHaveBeenCalledWith({
        queryKey: ['meetings', 'payPromise', 'status', { meetingId: M1 }],
      });
      expect(moduleInvalidate).not.toHaveBeenCalled();
      scopedInvalidate.mockClear();

      // Terminal AI rejected error ({ code: 'AI_STOPPED' }) also invalidates meetings.payPromise.status.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-vy"]'));
        const err = Object.assign(new Error('AI stopped'), { code: 'AI_STOPPED' });
        stoppedVy.reject(err);
        await flushMicrotasks();
      });
      expect(scopedInvalidate).toHaveBeenCalledWith({
        queryKey: ['meetings', 'payPromise', 'status', { meetingId: M1 }],
      });
      expect(moduleInvalidate).not.toHaveBeenCalled();
      scopedInvalidate.mockClear();

      // Org switch mid-flight drops terminal AI settlement without invalidating the new org's status cache.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-vy"]'));
      });
      setCurrentOrg('beta');
      await act(async () => {
        crossOrgVy.resolve({
          state: 'failed',
          errorCode: 'AI_BUDGET_EXHAUSTED',
          proposal: null,
          parties: [],
          dropped: 0,
        });
        await flushMicrotasks();
      });
      expect(scopedInvalidate).not.toHaveBeenCalled();
      expect(moduleInvalidate).not.toHaveBeenCalled();
    } finally {
      scopedInvalidate.mockRestore();
      moduleInvalidate.mockRestore();
    }
  });

  it('locks apply synchronously, disables NativeSelect while pending, captures submitted party name, and fences stale onSuccess/onError on party removal', async () => {
    seedCheck(rpcState.scopedClient, {
      meetingId: M1,
      parties: [
        { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: P2, name: 'Công ty Nam Phương', pausedUntil: null },
      ],
      proposal: PROPOSAL_1,
    });

    const firstPause = createDeferred<{
      partyId: string;
      termsDays: number | null;
      effectiveTermsDays: number;
      pausedUntil: string | null;
    }>();
    const removedPartyPause = createDeferred<{
      partyId: string;
      termsDays: number | null;
      effectiveTermsDays: number;
      pausedUntil: string | null;
    }>();
    rpcState.pauseSet.mockReturnValueOnce(firstPause.promise).mockReturnValueOnce(removedPartyPause.promise);

    const { container, render } = mount(<MeetingPayPromise meetingId={M1} />);
    await render();

    const select = container.querySelector('[data-testid="meeting-pay-promise-party"]');
    await act(async () => {
      setSelectValue(select, P1);
    });

    // Double-click Apply synchronously before re-render -> at most 1 write, and select becomes disabled while pending.
    const applyBtn = container.querySelector('[data-testid="meeting-pay-promise-apply"]');
    await act(async () => {
      clickNode(applyBtn);
      clickNode(applyBtn);
      await flushMicrotasks();
    });
    expect(rpcState.pauseSet).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="meeting-pay-promise-party"]')?.disabled).toBe(true);

    // Rename P1 in cached parties mid-flight: onSuccess uses captured submitted name from mutation context.
    await act(async () => {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [
          { partyId: P1, name: 'Công ty Hoa Mai (đổi tên)', pausedUntil: null },
          { partyId: P2, name: 'Công ty Nam Phương', pausedUntil: null },
        ],
        proposal: PROPOSAL_1,
      });
      await flushMicrotasks();
    });

    await act(async () => {
      firstPause.resolve({ partyId: P1, termsDays: null, effectiveTermsDays: 15, pausedUntil: '2026-12-20' });
      await flushMicrotasks();
    });
    const savedEl = container.querySelector('[data-testid="meeting-pay-promise-saved"]');
    expect(savedEl?.textContent).toContain('Công ty Hoa Mai');
    expect(savedEl?.textContent).not.toContain('đổi tên');
    expect(container.querySelector('[data-testid="meeting-pay-promise-party"]')?.disabled).toBe(false);

    // Switch to P2, start apply, then remove P2 from refreshed parties mid-flight -> late error is fenced out.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-pay-promise-party"]'), P2);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(rpcState.pauseSet).toHaveBeenCalledTimes(2);

    await act(async () => {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [
          { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
          { partyId: P3, name: 'Công ty Minh Châu', pausedUntil: null },
        ],
        proposal: PROPOSAL_1,
      });
      await flushMicrotasks();
    });

    await act(async () => {
      removedPartyPause.reject(new Error('party vanished mid-flight'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.getAttribute('data-pause-effect')).toBe(
      'no_customer',
    );
  });

  it('resets stale pickedPartyId, savedNotice, and copy feedback on party removal, party switch, org switch, and proposal updates', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });

    seedCheck(rpcState.scopedClient, {
      meetingId: M1,
      parties: [
        { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: P2, name: 'Công ty Nam Phương', pausedUntil: null },
      ],
      proposal: PROPOSAL_1,
    });
    rpcState.pauseSet.mockResolvedValue({
      partyId: P2,
      termsDays: null,
      effectiveTermsDays: 15,
      pausedUntil: '2026-12-20',
    });

    const { container, render } = mount(<MeetingPayPromise meetingId={M1} />);
    await render();

    // Pick P2, copy memo, and apply pause.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-pay-promise-party"]'), P2);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-copy"]'));
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe(
      viMessages.meetings.payPromise.copied,
    );
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')).toBeNull();

    // Refresh parties without P2 -> resets pickedPartyId, clears savedNotice and copy feedback, restores preview.
    await act(async () => {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [
          { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
          { partyId: P3, name: 'Công ty Minh Châu', pausedUntil: null },
        ],
        proposal: PROPOSAL_1,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-party"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.getAttribute('data-pause-effect')).toBe(
      'no_customer',
    );

    // Pick P1, apply and copy, then switch to P3 -> clears savedNotice and copy feedback.
    rpcState.pauseSet.mockResolvedValueOnce({
      partyId: P1,
      termsDays: null,
      effectiveTermsDays: 15,
      pausedUntil: '2026-12-20',
    });
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-pay-promise-party"]'), P1);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-copy"]'));
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe(
      viMessages.meetings.payPromise.copied,
    );

    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="meeting-pay-promise-party"]'), P3);
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.textContent).toContain('Công ty Minh Châu');

    // Apply on P3 + copy, then update proposal.promisedOn / citedLine -> clears savedNotice & copy so updated previewText shows.
    rpcState.pauseSet.mockResolvedValueOnce({
      partyId: P3,
      termsDays: null,
      effectiveTermsDays: 15,
      pausedUntil: '2026-12-20',
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-copy"]'));
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).not.toBeNull();

    await act(async () => {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [
          { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
          { partyId: P3, name: 'Công ty Minh Châu', pausedUntil: null },
        ],
        proposal: PROPOSAL_2,
      });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.textContent).toContain('28/12/2026');

    // Apply on P3 + copy again, then switch org -> resets pickedPartyId, savedNotice, and copy feedback.
    rpcState.pauseSet.mockResolvedValueOnce({
      partyId: P3,
      termsDays: null,
      effectiveTermsDays: 15,
      pausedUntil: '2026-12-28',
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-copy"]'));
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe(
      viMessages.meetings.payPromise.copied,
    );

    setCurrentOrg('beta');
    await render(<MeetingPayPromise meetingId={M1} />);
    expect(container.querySelector('[data-testid="meeting-pay-promise-party"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-pay-promise-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="meeting-pay-promise-preview"]')?.getAttribute('data-pause-effect')).toBe(
      'no_customer',
    );
  });

  it('uses scoped useQueryClient() and fences paymentReminders.* invalidations by active org and module epoch', async () => {
    const scopedInvalidate = vi.spyOn(rpcState.scopedClient, 'invalidateQueries');
    const moduleInvalidate = vi.spyOn(rpcState.moduleClient, 'invalidateQueries');

    try {
      seedCheck(rpcState.scopedClient, {
        meetingId: M1,
        parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }],
        proposal: PROPOSAL_1,
      });

      const okPause = createDeferred<{
        partyId: string;
        termsDays: number | null;
        effectiveTermsDays: number;
        pausedUntil: string | null;
      }>();
      const crossOrgPause = createDeferred<{
        partyId: string;
        termsDays: number | null;
        effectiveTermsDays: number;
        pausedUntil: string | null;
      }>();
      const moduleSwitchPause = createDeferred<{
        partyId: string;
        termsDays: number | null;
        effectiveTermsDays: number;
        pausedUntil: string | null;
      }>();
      rpcState.pauseSet
        .mockReturnValueOnce(okPause.promise)
        .mockReturnValueOnce(crossOrgPause.promise)
        .mockReturnValueOnce(moduleSwitchPause.promise);

      const { container, render } = mount(<MeetingPayPromise meetingId={M1} />);
      await render();

      // Same org + epoch invalidates scoped QueryClient and never touches module-level queryClient.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
        okPause.resolve({ partyId: P1, termsDays: null, effectiveTermsDays: 15, pausedUntil: '2026-12-20' });
        await flushMicrotasks();
      });
      const invalidatedKeys = scopedInvalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(invalidatedKeys).toContain(JSON.stringify(['meetings', 'payPromise', 'check', { meetingId: M1 }]));
      expect(invalidatedKeys).toContain(JSON.stringify(['paymentReminders', 'customer', 'get', { partyId: P1 }]));
      expect(invalidatedKeys).toContain(JSON.stringify(['paymentReminders', 'customer', 'list']));
      expect(invalidatedKeys).toContain(JSON.stringify(['paymentReminders', 'list']));
      expect(invalidatedKeys).toContain(JSON.stringify(['paymentReminders', 'draft']));
      expect(moduleInvalidate).not.toHaveBeenCalled();

      // Switch org mid-flight: neither savedNotice nor paymentReminders.* invalidation runs.
      scopedInvalidate.mockClear();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      });
      setCurrentOrg('beta');
      await render(<MeetingPayPromise meetingId={M1} />);
      await act(async () => {
        crossOrgPause.resolve({ partyId: P1, termsDays: null, effectiveTermsDays: 15, pausedUntil: '2026-12-20' });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
      expect(scopedInvalidate).not.toHaveBeenCalled();
      expect(moduleInvalidate).not.toHaveBeenCalled();

      // Change org modules mid-flight: module epoch fence blocks stale notice and paymentReminders.* invalidation.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      });
      await act(async () => {
        setOrgModules(['kernel', 'meetings', 'finance', 'crm']);
        await flushMicrotasks();
      });
      await act(async () => {
        moduleSwitchPause.resolve({ partyId: P1, termsDays: null, effectiveTermsDays: 15, pausedUntil: '2026-12-20' });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="meeting-pay-promise-saved"]')).toBeNull();
      expect(scopedInvalidate).not.toHaveBeenCalled();
      expect(moduleInvalidate).not.toHaveBeenCalled();
    } finally {
      scopedInvalidate.mockRestore();
      moduleInvalidate.mockRestore();
    }
  });

  it('wires section aria-labelledby, select aria-describedby, aria-live="polite" on status blocks, and min-h-11 sm:min-h-9 touch targets', async () => {
    // 1. Vy card accessibility.
    seedCheck(rpcState.scopedClient, {
      meetingId: M1,
      parties: [{ partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null }],
      proposal: null,
    });
    seedStatus(rpcState.scopedClient, M1, true);

    const { container, render } = mount(<MeetingPayPromise meetingId={M1} />);
    await render();

    const vySection = container.querySelector('[data-testid="meeting-pay-promise-vy-card"]');
    const vyLabelledBy = vySection?.getAttribute('aria-labelledby');
    expect(vyLabelledBy).toBeTruthy();
    const vyHeading = vyLabelledBy ? container.querySelector(`[id="${vyLabelledBy}"]`) : null;
    expect(vyHeading?.tagName).toBe('H3');
    expect(vyHeading?.textContent).toBe(viMessages.meetings.payPromise.title);
    const vyBtn = container.querySelector('[data-testid="meeting-pay-promise-vy"]');
    expect(vyBtn?.className).toContain('min-h-11');
    expect(vyBtn?.className).toContain('sm:min-h-9');
    for (const statusEl of container.querySelectorAll('[role="status"]')) {
      expect(statusEl.getAttribute('aria-live')).toBe('polite');
    }

    // 2. Main PayPromiseCard accessibility with multi-party select and pause error.
    seedCheck(rpcState.scopedClient, {
      meetingId: M2,
      parties: [
        { partyId: P1, name: 'Công ty Hoa Mai', pausedUntil: null },
        { partyId: P2, name: 'Công ty Nam Phương', pausedUntil: '2026-12-25' },
      ],
      proposal: PROPOSAL_1,
    });
    rpcState.pauseSet.mockRejectedValueOnce(new Error('network failure'));

    await render(<MeetingPayPromise meetingId={M2} />);

    const cardSection = container.querySelector('[data-testid="meeting-pay-promise"]');
    const cardLabelledBy = cardSection?.getAttribute('aria-labelledby');
    expect(cardLabelledBy).toBeTruthy();
    const cardHeading = cardLabelledBy ? container.querySelector(`[id="${cardLabelledBy}"]`) : null;
    expect(cardHeading?.tagName).toBe('H3');
    expect(cardHeading?.textContent).toBe(viMessages.meetings.payPromise.title);

    const select = container.querySelector('[data-testid="meeting-pay-promise-party"]');
    const preview = container.querySelector('[data-testid="meeting-pay-promise-preview"]');
    expect(preview?.id).toBeTruthy();
    expect(select?.getAttribute('aria-describedby')?.split(/\s+/)).toContain(preview?.id);

    // Every role="status" element has aria-live="polite".
    const statusBlocks = container.querySelectorAll('[role="status"]');
    expect(statusBlocks.length).toBeGreaterThanOrEqual(2);
    for (const statusEl of statusBlocks) {
      expect(statusEl.getAttribute('aria-live')).toBe('polite');
    }

    // Both Apply and Copy buttons enforce 44 px mobile / 36 px sm+ touch targets.
    const applyBtn = container.querySelector('[data-testid="meeting-pay-promise-apply"]');
    const copyBtn = container.querySelector('[data-testid="meeting-pay-promise-copy"]');
    expect(applyBtn?.className).toContain('min-h-11');
    expect(applyBtn?.className).toContain('sm:min-h-9');
    expect(copyBtn?.className).toContain('min-h-11');
    expect(copyBtn?.className).toContain('sm:min-h-9');

    // Selecting P1 and failing Apply links the ErrorText id into aria-describedby.
    await act(async () => {
      setSelectValue(select, P1);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-pay-promise-apply"]'));
      await flushMicrotasks();
    });
    const alertEl = container.querySelector('[role="alert"]');
    expect(alertEl?.id).toBeTruthy();
    expect(container.querySelector('[data-testid="meeting-pay-promise-party"]')?.getAttribute('aria-describedby')?.split(/\s+/)).toContain(
      alertEl?.id,
    );
  });
});
