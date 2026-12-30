// SPDX-License-Identifier: AGPL-3.0-only
// Mounted browser-like DOM tests for EInvoiceConnectionsCard (#2565): calling connect.reset() on success clears an earlier connect error after a subsequent successful connect or reconnect.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EInvoiceConnection, EInvoiceProviderInfo, EInvoiceSeries, LegalEntity } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  providers: [] as EInvoiceProviderInfo[],
  connections: [] as EInvoiceConnection[],
  series: [] as EInvoiceSeries[],
  entities: [] as LegalEntity[],
  connectResults: [] as Array<{ ok: true; id: string } | { ok: false; error: Error }>,
  connectCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => {
            const route = path.join('.');
            return {
              queryKey: path,
              queryFn: async () => {
                if (route === 'einvoice.providers') return [...testState.providers];
                if (route === 'einvoice.connections.list') return [...testState.connections];
                if (route === 'einvoice.series.list') return [...testState.series];
                if (route === 'legalEntities.list') return [...testState.entities];
                return [];
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: Record<string, unknown>) => {
                if (route === 'einvoice.connections.connect') {
                  testState.connectCalls.push(input);
                  const next = testState.connectResults.shift();
                  if (next && !next.ok) throw next.error;
                  const id = next?.id ?? 'k-new';
                  testState.connections = [
                    {
                      id,
                      connectionId: 'c-new',
                      legalEntityId: String(input.legalEntityId ?? 'e1'),
                      provider: String(input.provider ?? 'sandbox'),
                      sellerTaxCode: '0100109100',
                      displayName: 'Nhà cung cấp hóa đơn thử nghiệm',
                      status: 'active',
                      lastTestState: null,
                      lastTestedAt: null,
                    },
                  ];
                  return { id };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Install scoped DOM with `oninput`/`onchange` before loading react-dom/client so React 19 tracks input/change events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { EInvoiceConnectionsCard } = await import('../src/routes/einvoice-connections.tsx');

const AT = '2026-11-03T00:00:00.000Z';
const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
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

describe('EInvoiceConnectionsCard DOM behavior (#2565)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.providers = [{ id: 'misa', offline: false, connectFields: ['user', 'password'] }];
    testState.connections = [];
    testState.series = [];
    testState.entities = [{ id: 'e1', name: 'Công ty TNHH Mẫu', kind: 'company', taxCode: null, parentId: null, isDefault: true, createdAt: AT, updatedAt: AT }];
    testState.connectResults = [];
    testState.connectCalls = [];
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountCard(): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <EInvoiceConnectionsCard role="owner" layout="inline" />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    return container;
  }

  it('clears a previous connect error and typed fields when a subsequent connect succeeds', async () => {
    testState.connectResults = [
      { ok: false, error: new Error('Invalid tax code or credentials') },
      { ok: true, id: 'k-ok' },
    ];
    const container = await mountCard();
    await waitUntil(() => container.querySelector('form') !== null, 'connect form mounted');
    const form = container.querySelector('form')!;
    const inputs = form.querySelectorAll('input');
    expect(inputs.length).toBe(3);

    await act(async () => {
      setInputValue(inputs[0]!, '0100109100');
      setInputValue(inputs[1]!, 'ketoan');
      setInputValue(inputs[2]!, 'wrong-secret');
    });
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('Invalid tax code or credentials'), 'error displayed');

    await act(async () => {
      setInputValue(inputs[2]!, 'good-secret');
    });
    await act(async () => {
      submitForm(form);
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes(en.einvoiceConnections.status.active), 'connected item displayed');

    expect(container.textContent).not.toContain('Invalid tax code or credentials');
    expect(inputs[0]!.value).toBe('');
    expect(inputs[1]!.value).toBe('');
    expect(inputs[2]!.value).toBe('');
    expect(testState.connectCalls).toHaveLength(2);
  });
});
