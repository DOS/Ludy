// SPDX-License-Identifier: AGPL-3.0-only
// Regression test for #8725: each company grant row in OrgMcpGrants keeps its own setCoworker mutation state
// so changing grant B while grant A is pending or waiting on step-up never drops grant A's error or retry prompt.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpGrantView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  calls: [] as Array<{ grantId: string; coworker: string | null; deferred: Deferred<unknown> }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.resolve(state.queryClient.getQueryData(path)) });
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: (vars: { grantId: string; coworker: string | null }) => {
              const d = deferred<unknown>();
              state.calls.push({ grantId: vars.grantId, coworker: vars.coworker, deferred: d });
              return d.promise;
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => (e as { code?: string } | null)?.code === 'STEP_UP_REQUIRED',
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    StepUpPrompt: ({ action, onVerified, onCancel }: { action: string; onVerified: () => void; onCancel: () => void }) =>
      h(
        'div',
        { 'data-testid': 'step-up-prompt', 'data-action': action },
        h('button', { type: 'button', 'data-testid': 'step-up-verify', onClick: onVerified }, 'Verify'),
        h('button', { type: 'button', 'data-testid': 'step-up-cancel', onClick: onCancel }, 'Cancel'),
      ),
  };
});

const { OrgMcpGrants } = await import('../src/components/org-mcp-grants.tsx');

function findAll(root: FakeDomNode, pred: (n: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const walk = (node: FakeDomNode) => {
    if (pred(node)) out.push(node);
    for (const child of node.childNodes) {
      if (child instanceof FakeDomNode) walk(child);
    }
  };
  walk(root);
  return out;
}

// React Query settles a mutation and notifies observers on later macrotasks, and the onError/onSuccess
// invalidation refetches the grant queries, so one setTimeout(0) tick is not always enough under CI load (#8893).
// Poll inside act() until the expected effect is rendered instead of reading the tree once.
async function settle(check: () => void): Promise<void> {
  await vi.waitFor(
    async () => {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 0));
      });
      check();
    },
    { timeout: 2000, interval: 10 },
  );
}

function triggerReactChange(node: FakeDomNode, value: string): void {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? ((node as unknown as Record<string, unknown>)[propsKey] as { onChange?: (e: { target: { value: string } }) => void }) : undefined;
  if (!props?.onChange) throw new Error('missing React onChange handler');
  props.onChange({ target: { value } });
}

function triggerReactClick(node: FakeDomNode): void {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? ((node as unknown as Record<string, unknown>)[propsKey] as { onClick?: () => void }) : undefined;
  if (!props?.onClick) throw new Error('missing React onClick handler');
  props.onClick();
}

describe('OrgMcpGrants per-grant coworker mutation isolation (#8725)', () => {
  const domHarness = createScopedDomHarness();
  let hadLocation = false;
  let savedLocation: unknown;

  beforeEach(() => {
    state.calls.length = 0;
    state.queryClient.clear();
    hadLocation = Object.prototype.hasOwnProperty.call(globalThis, 'location');
    savedLocation = (globalThis as Record<string, unknown>).location;
    (globalThis as Record<string, unknown>).location = { origin: 'https://app.example.test' };
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (hadLocation) (globalThis as Record<string, unknown>).location = savedLocation;
    else delete (globalThis as Record<string, unknown>).location;
  });

  it('preserves grant A step-up prompt and retry when grant B is changed before grant A settles', async () => {
    const grantA: McpGrantView = {
      id: 'grant-a',
      userId: 'u-1',
      clientId: 'c-a',
      clientName: 'Client A',
      clientHost: 'a.example.test',
      scopes: ['ludy.read', 'ludy.engage.write'],
      createdAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2099-01-01T00:00:00.000Z',
      lastUsedAt: null,
      revokedAt: null,
      kind: 'company',
      mine: true,
      coworker: null,
    };
    const grantB: McpGrantView = {
      ...grantA,
      id: 'grant-b',
      clientId: 'c-b',
      clientName: 'Client B',
      clientHost: 'b.example.test',
    };
    state.queryClient.setQueryData(['mcp', 'grant', 'list'], [grantA, grantB]);
    state.queryClient.setQueryData(['mcp', 'memberGrants', 'get'], { enabled: true });
    state.queryClient.setQueryData(['mcp', 'wake', 'get'], []);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <OrgMcpGrants members={[{ userId: 'u-1', displayName: 'Owner', email: 'owner@example.test' }]} viewerRole="owner" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rows = findAll(container, (n) => n.getAttribute('data-testid') === 'org-mcp-grant');
    expect(rows).toHaveLength(2);
    const selectA = findAll(rows[0]!, (n) => n.getAttribute('data-testid') === 'org-mcp-grant-coworker-select')[0]!;
    const selectB = findAll(rows[1]!, (n) => n.getAttribute('data-testid') === 'org-mcp-grant-coworker-select')[0]!;

    // User changes grant A, then changes grant B before grant A settles.
    await act(async () => {
      triggerReactChange(selectA, 'sales');
    });
    await act(async () => {
      triggerReactChange(selectB, 'marketing');
    });

    await settle(() => {
      expect(state.calls.map((c) => [c.grantId, c.coworker])).toEqual([
        ['grant-a', 'sales'],
        ['grant-b', 'marketing'],
      ]);
    });

    // Grant B succeeds, then grant A fails with STEP_UP_REQUIRED.
    await act(async () => {
      state.calls[1]!.deferred.resolve({ grantId: 'grant-b', coworker: 'marketing' });
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      state.calls[0]!.deferred.reject(Object.assign(new Error('MFA required'), { code: 'STEP_UP_REQUIRED' }));
      await new Promise((r) => setTimeout(r, 0));
    });

    // Grant A retains its StepUpPrompt; Grant B has none. Wait for both mutations to settle and render.
    let promptsA: FakeDomNode[] = [];
    let promptsB: FakeDomNode[] = [];
    await settle(() => {
      const updatedRows = findAll(container, (n) => n.getAttribute('data-testid') === 'org-mcp-grant');
      expect(updatedRows).toHaveLength(2);
      promptsA = findAll(updatedRows[0]!, (n) => n.getAttribute('data-testid') === 'step-up-prompt');
      promptsB = findAll(updatedRows[1]!, (n) => n.getAttribute('data-testid') === 'step-up-prompt');
      expect(promptsA).toHaveLength(1);
      expect(promptsB).toHaveLength(0);
    });

    // Completing step-up on grant A retries grant A with its original selection ('sales').
    const verifyBtn = findAll(promptsA[0]!, (n) => n.getAttribute('data-testid') === 'step-up-verify')[0]!;
    await act(async () => {
      triggerReactClick(verifyBtn);
      await new Promise((r) => setTimeout(r, 0));
    });
    await settle(() => {
      expect(state.calls).toHaveLength(3);
    });
    expect(state.calls[2]!.grantId).toBe('grant-a');
    expect(state.calls[2]!.coworker).toBe('sales');
    await act(async () => {
      state.calls[2]!.deferred.resolve({ grantId: 'grant-a', coworker: 'sales' });
      await new Promise((r) => setTimeout(r, 0));
    });
  });
});
