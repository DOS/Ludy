// SPDX-License-Identifier: AGPL-3.0-only
// "Authorize" of a Shopee connection (#5471; PO decision of 2026-11-29, conditions of option B), mounted: the seller types the partner key again and the browser signs the consent address. The key is in
// no request (the API call carries the connection's id and nothing else; a spy on fetch and XMLHttpRequest sees no body, header or address with it), not in the address, not in the query or mutation cache, not in
// localStorage or sessionStorage, and the field is cleared right after; a failure clears it too. There is no <form>: nothing is submitted, so a password manager has nothing to offer to save.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const KEY = 'test-only-partner-key-NEVER-SENT';
const ADDRESS = `https://partner.shopeemobile.com/api/v2/shop/auth_partner?partner_id=1000012&redirect=${encodeURIComponent('https://app.example.test/marketplace/oauth/shopee/callback?state=STATE-0123456789abcdef')}`;

// What the page sent over the network, as text, and what the browser's storage holds.
const network = vi.hoisted(() => ({ sent: [] as string[] }));

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  startCalls: [] as Array<Record<string, unknown>>,
  startError: null as Error | null,
  remembered: [] as Array<{ state: string; slug: string }>,
  assigned: [] as string[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: Record<string, unknown>) => {
              testState.startCalls.push(input);
              if (testState.startError) throw testState.startError;
              return { authorizeUrl: ADDRESS, expiresAt: '2026-11-29T10:00:00.000Z' };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });
  return { orpc: makeApi([]), queryClient: testState.queryClient, errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)), takeOrgLeftNotice: () => null };
});

vi.mock('../src/lib/oauth.ts', () => ({
  rememberOAuthAttempt: (state: string, slug: string) => {
    testState.remembered.push({ state, slug });
  },
  takeOAuthAttempt: () => null,
}));

// Install the scoped DOM before loading react-dom/client so React 19 enables event tracking on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ShopeeAuthorize } = await import('../src/components/shopee-authorize.tsx');
const { shopeeConsentSignature } = await import('../src/lib/shopee-consent.ts');


// Every piece of an outgoing request, flattened to text: the address, the method, the headers and the body.
function describeRequest(input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }): string {
  const headers = init?.headers instanceof Headers ? [...init.headers.entries()] : init?.headers;
  return JSON.stringify([String(input instanceof Request ? input.url : input), init?.method ?? 'GET', headers ?? null, init?.body === undefined || init.body === null ? null : String(init.body)]);
}
class SpyXhr {
  open(method: string, url: string | URL): void {
    network.sent.push(JSON.stringify(['xhr.open', method, String(url)]));
  }
  setRequestHeader(name: string, value: string): void {
    network.sent.push(JSON.stringify(['xhr.header', name, value]));
  }
  send(body?: unknown): void {
    network.sent.push(JSON.stringify(['xhr.send', body === undefined || body === null ? null : String(body)]));
  }
}
// Everything in localStorage and sessionStorage, as text ('' where a storage is not there: the page works without them).
function storageDump(): string {
  const out: string[] = [];
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      const store = (globalThis as unknown as Record<string, Storage | undefined>)[name];
      if (!store) continue;
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i) ?? '';
        out.push(`${name}:${key}=${store.getItem(key) ?? ''}`);
      }
    } catch {
      // A storage that throws holds nothing the page put there.
    }
  }
  return out.join('\n');
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}
const clickNode = (node: FakeDomNode): void => {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};

const continueButton = (container: FakeDomNode): FakeDomNode => {
  const found = [...container.querySelectorAll('button')].find((b) => b.textContent === catalog('en').marketplaceConnections.shopeeContinue);
  expect(found).toBeDefined();
  return found!;
};

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('Authorize of a Shopee connection: the partner key signs the address in the browser and goes nowhere else', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    testState.queryClient.clear();
    testState.startCalls = [];
    testState.startError = null;
    testState.remembered = [];
    testState.assigned = [];
    network.sent = [];
    vi.stubGlobal('location', { origin: 'https://app.example.test', assign: (url: string) => testState.assigned.push(url) });
    vi.stubGlobal('fetch', (input: unknown, init?: { method?: string; headers?: unknown; body?: unknown }) => {
      network.sent.push(describeRequest(input, init));
      return Promise.resolve(new Response('{}'));
    });
    vi.stubGlobal('XMLHttpRequest', SpyXhr);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await domHarness.teardownScopedDom();
  });

  async function mount(locale: 'en' | 'vi' = 'en'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const node: ReactNode = (
      <QueryClientProvider client={testState.queryClient}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
          <ShopeeAuthorize connectionId="11111111-1111-4111-8111-111111111111" orgSlug="acme" again={false} highlight={false} />
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(node);
      await flushAsync();
    });
    return container;
  }

  async function open(container: FakeDomNode): Promise<{ input: FakeDomNode }> {
    const button = container.querySelector('button');
    expect(button?.textContent).toBe(catalog('en').marketplaceConnections.authorize);
    await act(async () => {
      clickNode(button!);
      await flushAsync();
    });
    const input = container.querySelector('input[type="password"]');
    expect(input).not.toBeNull();
    // No <form>: nothing is submitted, so a password manager has no submission to offer to save.
    expect(container.querySelector('form')).toBeNull();
    return { input: input! };
  }

  it('asks for the partner key only after "Authorize" is pressed, as a hidden field with the words that say it is not sent or kept', async () => {
    const container = await mount();
    expect(container.querySelector('input')).toBeNull();
    const { input } = await open(container);
    expect(input.getAttribute('type')).toBe('password');
    // Password managers are asked not to fill or save the field.
    for (const name of ['data-1p-ignore', 'data-lpignore', 'data-bwignore', 'data-form-type']) expect(input.hasAttribute(name), name).toBe(true);
    expect(container.textContent).toContain(catalog('en').marketplaceConnections.shopeeKeyNote);
    expect(container.textContent).toContain(catalog('en').marketplaceConnections.shopeeKeyLabel);
  });

  it('signs the address with the typed key, sends the API only the connection id, goes to Shopee with timestamp and sign and no key, remembers the org under the state, and clears the field', async () => {
    const container = await mount();
    const { input } = await open(container);
    await act(async () => {
      setInputValue(input, KEY);
      await flushAsync();
    });
    await act(async () => {
      clickNode(continueButton(container));
      await flushAsync();
    });
    await waitUntil(() => testState.assigned.length === 1, 'the browser went to Shopee');
    // The only request: the connection's id.
    expect(testState.startCalls).toEqual([{ id: '11111111-1111-4111-8111-111111111111' }]);
    expect(JSON.stringify(testState.startCalls)).not.toContain(KEY);
    // The address is Shopee's, signed by the key, and holds no key.
    const url = new URL(testState.assigned[0]!);
    expect(url.origin).toBe('https://partner.shopeemobile.com');
    expect(url.pathname).toBe('/api/v2/shop/auth_partner');
    const timestamp = Number(url.searchParams.get('timestamp'));
    expect(Number.isInteger(timestamp) && timestamp > 1_700_000_000).toBe(true);
    expect(url.searchParams.get('sign')).toBe(await shopeeConsentSignature(KEY, '1000012', timestamp));
    expect(testState.assigned[0]).not.toContain(KEY);
    expect(decodeURIComponent(testState.assigned[0]!)).not.toContain(KEY);
    // The org is remembered under the state that rode in the redirect.
    expect(testState.remembered).toEqual([{ state: 'STATE-0123456789abcdef', slug: 'acme' }]);
    // No request the page made on its own (fetch or XMLHttpRequest) carries the key in its address, method, headers or body, and storage holds none of it. (The API call itself is the mocked mutation above:
    // its input is what `startCalls` shows.)
    expect(network.sent.join('\n')).not.toContain(KEY);
    expect(network.sent).toEqual([]);
    expect(storageDump()).not.toContain(KEY);
    // Nothing of the key is left in the caches, and the field is cleared.
    expect(JSON.stringify(testState.queryClient.getMutationCache().getAll().map((m) => [m.state.variables, m.state.data]))).not.toContain(KEY);
    await waitUntil(() => (container.querySelector('input[type="password"]')?.value ?? '') === '', 'the field is cleared');
  });

  it('clears the field and says why when the API refuses, and goes nowhere', async () => {
    testState.startError = new Error('MARKETPLACE_DISABLED');
    const container = await mount();
    const { input } = await open(container);
    await act(async () => {
      setInputValue(input, KEY);
      await flushAsync();
    });
    await act(async () => {
      clickNode(continueButton(container));
      await flushAsync();
    });
    await waitUntil(() => container.textContent.includes('MARKETPLACE_DISABLED'), 'the reason is shown');
    expect(testState.assigned).toEqual([]);
    expect(testState.remembered).toEqual([]);
    expect(network.sent.join('\n')).not.toContain(KEY);
    expect(storageDump()).not.toContain(KEY);
    expect(container.querySelector('input[type="password"]')?.value ?? '').toBe('');
    expect(container.textContent).not.toContain(KEY);
  });

  it('cancelling closes the form and drops what was typed', async () => {
    const container = await mount();
    const { input } = await open(container);
    await act(async () => {
      setInputValue(input, KEY);
      await flushAsync();
    });
    const cancel = [...container.querySelectorAll('button')].find((b) => b.textContent === catalog('en').marketplaceConnections.shopeeCancel);
    expect(cancel).toBeDefined();
    await act(async () => {
      clickNode(cancel!);
      await flushAsync();
    });
    expect(container.querySelector('input')).toBeNull();
    expect(container.textContent).not.toContain(KEY);
    expect(testState.startCalls).toEqual([]);
    expect(network.sent).toEqual([]);
    expect(storageDump()).not.toContain(KEY);
  });
});
