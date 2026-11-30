// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for MarketplaceActions PayoutRow (#3214 notes 13 & 14):
// - Bank-line select starts with a localized empty choose placeholder and keeps submit disabled until a valid line is chosen;
// - Rotating the idempotency key whenever the selected bank line changes (especially after a failed request), while keeping the same key on retries of the same line.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplacePayoutToMatch } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const settlementId = '00000000-0000-4000-8000-0000000000a1';
const entity = '00000000-0000-4000-8000-0000000000e1';
const lineA = '00000000-0000-4000-8000-0000000000b1';
const lineB = '00000000-0000-4000-8000-0000000000b2';
const proposalId = '00000000-0000-4000-8000-0000000000d1';

const PAYOUT: MarketplacePayoutToMatch = {
  settlementId,
  legalEntityId: entity,
  platform: 'shopee',
  platformName: 'Shopee',
  periodFrom: '2026-10-01',
  periodTo: '2026-10-15',
  received: '304000',
  proposalId: null,
  candidates: [
    { id: lineA, date: '2026-10-20', amount: '304000', reference: 'FT2610200001' },
    { id: lineB, date: '2026-10-22', amount: '304000', reference: null },
  ],
  adjustable: [],
};

interface RequestCall {
  command: string;
  idempotencyKey: string;
  input: { settlementId: string; bankLineId: string; adjustments?: unknown[] };
}

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  requests: [] as RequestCall[],
  nextResults: [] as Array<{ ok: true; proposalId: string } | { ok: false; error: Error } | { promise: Promise<{ proposalId: string }> }>,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    Link: ({ children, to, params }: { children?: unknown; to: string; params?: Record<string, string> }) =>
      h('a', { href: to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '') }, children as never),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: async () => ({}) });
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    client: {
      inbox: {
        request: async (req: RequestCall) => {
          testState.requests.push(req);
          const next = testState.nextResults.shift();
          if (next) {
            if ('promise' in next) return await next.promise;
            if (!next.ok) throw next.error;
            return { proposalId: next.proposalId };
          }
          return { proposalId };
        },
      },
      marketplace: {
        returns: {
          decide: async () => ({}),
        },
      },
    },
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { PayoutRow } = await import('../src/components/marketplace-actions.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('PayoutRow bank-line placeholder and idempotency key rotation (#3214 notes 13 & 14)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.requests = [];
    testState.nextResults = [];
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
  });

  async function mountRow(locale: 'vi' | 'en' = 'en', payout: MarketplacePayoutToMatch = PAYOUT): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <I18nProvider>
          <table>
            <tbody>
              <PayoutRow p={payout} open />
            </tbody>
          </table>
        </I18nProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
    });
    return container;
  }

  it('starts with an empty localized choose placeholder and keeps submit disabled until a bank line is chosen (#3214 note 13)', async () => {
    const enRoot = await mountRow('en');
    const enSelect = enRoot.querySelector('select[data-testid="marketplace-line-select"]')!;
    const enSubmit = enRoot.querySelector('button[data-testid="marketplace-record"]')!;
    expect(enSelect.value).toBe('');
    expect(enSelect.getAttribute('aria-label')).toBe(en.marketplaceActions.pickLine);
    expect(enSelect.className).toContain('max-md:min-h-11');
    expect(enSubmit.className).toContain('max-md:min-h-11');
    expect(enSelect.options.map((o) => [o.value, o.textContent])[0]).toEqual(['', en.marketplaceActions.chooseLine]);
    expect(enSubmit.disabled).toBe(true);

    // Choosing a candidate enables the submit button; returning to the empty placeholder disables it again.
    await act(async () => {
      setSelectValue(enSelect, lineA);
    });
    expect(enSelect.value).toBe(lineA);
    expect(enSubmit.disabled).toBe(false);

    await act(async () => {
      setSelectValue(enSelect, '');
    });
    expect(enSelect.value).toBe('');
    expect(enSubmit.disabled).toBe(true);

    await domHarness.teardownScopedDom();

    const viRoot = await mountRow('vi');
    const viSelect = viRoot.querySelector('select[data-testid="marketplace-line-select"]')!;
    const viSubmit = viRoot.querySelector('button[data-testid="marketplace-record"]')!;
    expect(viSelect.value).toBe('');
    expect(viSelect.getAttribute('aria-label')).toBe(viMessages.marketplaceActions.pickLine);
    expect(viSelect.options.map((o) => [o.value, o.textContent])[0]).toEqual(['', viMessages.marketplaceActions.chooseLine]);
    expect(viSubmit.disabled).toBe(true);
  });

  it('keeps the same idempotency key on retries of one line, and rotates to a fresh key whenever the bank line changes (#3214 note 14)', async () => {
    const root = await mountRow('en');
    const select = root.querySelector('select[data-testid="marketplace-line-select"]')!;
    const submit = root.querySelector('button[data-testid="marketplace-record"]')!;

    // 1) Pick lineA and fail -> records key1 and displays the error.
    const conflict = Object.assign(new Error('Dòng sao kê đã dùng'), { code: 'MARKETPLACE_PAYOUT_BANK_LINE', status: 409 });
    testState.nextResults.push({ ok: false, error: conflict }, { ok: false, error: conflict }, { ok: false, error: conflict }, { ok: true, proposalId });

    await act(async () => {
      setSelectValue(select, lineA);
    });
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => root.querySelector('[data-testid="marketplace-record-error"]') !== null, 'first failure shown');
    expect(root.querySelector('[data-testid="marketplace-record-error"]')?.getAttribute('role')).toBe('alert');
    expect(testState.requests).toHaveLength(1);
    const key1 = testState.requests[0]!.idempotencyKey;
    expect(testState.requests[0]!.input.bankLineId).toBe(lineA);

    // 2) Retrying the exact same lineA reuses key1.
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => testState.requests.length === 2, 'retry request sent');
    expect(testState.requests[1]!.idempotencyKey).toBe(key1);
    expect(testState.requests[1]!.input.bankLineId).toBe(lineA);

    // 3) Switching to lineB clears the stale error and rotates to a fresh key2 !== key1.
    await act(async () => {
      setSelectValue(select, lineB);
    });
    expect(root.querySelector('[data-testid="marketplace-record-error"]')).toBeNull();
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => root.querySelector('[data-testid="marketplace-record-error"]') !== null, 'second failure shown');
    expect(root.querySelector('[data-testid="marketplace-record-error"]')?.getAttribute('role')).toBe('alert');
    expect(testState.requests).toHaveLength(3);
    const key2 = testState.requests[2]!.idempotencyKey;
    expect(key2).not.toBe(key1);
    expect(testState.requests[2]!.input.bankLineId).toBe(lineB);

    // 4) Switching back to lineA generates yet another fresh key3 (never reusing key1 or key2), and succeeds.
    await act(async () => {
      setSelectValue(select, lineA);
    });
    expect(root.querySelector('[data-testid="marketplace-record-error"]')).toBeNull();
    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => root.querySelector('[data-testid="marketplace-record-done"]') !== null, 'proposal link shown');
    expect(testState.requests).toHaveLength(4);
    const key3 = testState.requests[3]!.idempotencyKey;
    expect(key3).not.toBe(key1);
    expect(key3).not.toBe(key2);
    expect(testState.requests[3]!.input.bankLineId).toBe(lineA);
    expect(select.disabled).toBe(true);
    expect(root.querySelector('[data-testid="marketplace-record-done"]')?.querySelector('a')?.getAttribute('href')).toBe(`/o/acme/inbox/${proposalId}`);
  });

  it('disables bank-line and adjustment inputs while a payout request is pending, resets on failure, and locks after success', async () => {
    const root = await mountRow('en', {
      ...PAYOUT,
      adjustable: [{ lineId: lineA, source: 'other', amount: '6000', suggestedCostAmount: '4000' }],
    });
    const lineSelect = root.querySelector('select[data-testid="marketplace-line-select"]')!;
    const kindSelect = root.querySelector('select[data-testid="marketplace-adjustment-kind"]')!;
    const submit = root.querySelector('button[data-testid="marketplace-record"]')!;

    await act(async () => {
      setSelectValue(lineSelect, lineA);
      setSelectValue(kindSelect, 'carrier_compensation');
    });
    const costInput = root.querySelector('input[data-testid="marketplace-adjustment-cost"]')!;
    expect(submit.className).toContain('max-md:min-h-11');
    expect(lineSelect.disabled).toBe(false);
    expect(kindSelect.disabled).toBe(false);
    expect(costInput.disabled).toBe(false);
    expect(submit.disabled).toBe(false);

    const first = deferred<{ proposalId: string }>();
    const second = deferred<{ proposalId: string }>();
    testState.nextResults.push({ promise: first.promise }, { promise: second.promise });

    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => testState.requests.length === 1 && submit.disabled, 'first request in flight');
    expect(submit.disabled).toBe(true);
    expect(lineSelect.disabled).toBe(true);
    expect(kindSelect.disabled).toBe(true);
    expect(costInput.disabled).toBe(true);

    await act(async () => {
      first.reject(new Error('Temporary conflict'));
    });
    await waitUntil(() => root.querySelector('[data-testid="marketplace-record-error"]') !== null, 'pending error alert shown');
    expect(root.querySelector('[data-testid="marketplace-record-error"]')?.getAttribute('role')).toBe('alert');
    expect(submit.disabled).toBe(false);
    expect(lineSelect.disabled).toBe(false);
    expect(kindSelect.disabled).toBe(false);
    expect(costInput.disabled).toBe(false);

    await act(async () => {
      clickNode(submit);
    });
    await waitUntil(() => testState.requests.length === 2 && submit.disabled, 'second request in flight');
    expect(submit.disabled).toBe(true);
    expect(lineSelect.disabled).toBe(true);
    expect(kindSelect.disabled).toBe(true);
    expect(costInput.disabled).toBe(true);

    await act(async () => {
      second.resolve({ proposalId });
    });
    await waitUntil(() => root.querySelector('[data-testid="marketplace-record-done"]') !== null, 'submitted proposal shown');
    expect(lineSelect.disabled).toBe(true);
    expect(kindSelect.disabled).toBe(true);
    expect(costInput.disabled).toBe(true);
  });
});
