// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for sticky mobile-web / PWA quick-capture bar (issue #10128):
// md:hidden zero desktop layout shift, >=44px targets, localStorage draft persistence across reloads,
// offline banner & draft preservation, VI/EN i18n parity, and my-work.tsx wiring.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, TODO_TITLE_MAX } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const apiState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  createTodo: vi.fn(),
  toastCalls: [] as Array<{ message: string; tone?: string | undefined }>,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    apiState.toastCalls.push({ message, tone });
    return 1;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  apiState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    client: {
      notes: {
        todos: {
          create: (...args: unknown[]) => apiState.createTodo(...args),
        },
      },
    },
    orpc: {
      notes: {
        todos: {
          key: () => ['notes', 'todos'],
        },
      },
    },
    queryClient: apiState.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

const {
  TeamworkMobileQuickBar,
  clearMobileQuickBarDraft,
  mobileQuickBarDraftKey,
  readMobileQuickBarDraft,
  writeMobileQuickBarDraft,
} = await import('../src/components/projects/teamwork-mobile-quick-bar.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe('TeamworkMobileQuickBar storage helpers (#10128)', () => {
  it('scopes drafts by org slug, clips overlong drafts, and survives throwing Storage implementations', () => {
    const storage = createMemoryStorage();
    expect(mobileQuickBarDraftKey('Acme-Co')).toBe('ludy:my-work:mobile-draft:acme-co');
    expect(mobileQuickBarDraftKey('other org')).toBe('ludy:my-work:mobile-draft:other_org');

    writeMobileQuickBarDraft('acme', 'Follow up with vendor', storage);
    writeMobileQuickBarDraft('beta', 'Review Q1 contract', storage);
    expect(readMobileQuickBarDraft('acme', storage)).toBe('Follow up with vendor');
    expect(readMobileQuickBarDraft('beta', storage)).toBe('Review Q1 contract');

    writeMobileQuickBarDraft('acme', 'x'.repeat(TODO_TITLE_MAX + 25), storage);
    expect(readMobileQuickBarDraft('acme', storage)).toHaveLength(TODO_TITLE_MAX);

    clearMobileQuickBarDraft('acme', storage);
    expect(readMobileQuickBarDraft('acme', storage)).toBe('');
    expect(readMobileQuickBarDraft('beta', storage)).toBe('Review Q1 contract');

    const throwingStorage: Storage = {
      length: 0,
      clear: () => {
        throw new Error('blocked');
      },
      getItem: () => {
        throw new Error('blocked');
      },
      key: () => null,
      removeItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() => writeMobileQuickBarDraft('acme', 'Draft', throwingStorage)).not.toThrow();
    expect(readMobileQuickBarDraft('acme', throwingStorage)).toBe('');
    expect(() => clearMobileQuickBarDraft('acme', throwingStorage)).not.toThrow();
  });
});

describe('TeamworkMobileQuickBar SSR, mounted DOM, offline draft persistence, and parity (#10128)', () => {
  const domHarness = createScopedDomHarness();
  let originalLocalStorageDescriptor: PropertyDescriptor | undefined;
  let originalNavigatorDescriptor: PropertyDescriptor | undefined;

  function installBrowserEnv(storage: Storage, online: boolean) {
    originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: storage,
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { onLine: online },
    });
  }

  afterEach(async () => {
    apiState.createTodo.mockReset();
    apiState.toastCalls.length = 0;
    await domHarness.teardownScopedDom();
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorageDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).localStorage;
    }
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
    originalLocalStorageDescriptor = undefined;
    originalNavigatorDescriptor = undefined;
  });

  it('renders md:hidden sticky mobile bar with >=44px touch targets and zero desktop layout shift', () => {
    const storage = createMemoryStorage();
    installBrowserEnv(storage, true);

    const html = renderToStaticMarkup(
      <QueryClientProvider client={apiState.queryClient}>
        <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
          <TeamworkMobileQuickBar orgSlug="acme" />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="teamwork-mobile-quick-bar"');
    expect(html).toContain('md:hidden');
    expect(html).toContain('fixed inset-x-0 bottom-0');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="teamwork-mobile-quick-bar-input"');
    expect(html).toContain('data-testid="teamwork-mobile-quick-bar-submit"');

    const myWorkSrc = readFileSync(
      join(import.meta.dirname, '..', 'src/routes/my-work.tsx'),
      'utf8',
    );
    expect(myWorkSrc).toContain('<TeamworkMobileQuickBar');
    expect(myWorkSrc).toContain('pb-[calc(6rem+env(safe-area-inset-bottom))]');
    expect(html).toContain('pb-[max(0.5rem,env(safe-area-inset-bottom))]');
  });

  it('persists draft across reload, shows offline banner while offline, and submits cleanly once online', async () => {
    const storage = createMemoryStorage();
    installBrowserEnv(storage, true);
    apiState.createTodo.mockResolvedValue({ todoId: 'todo-1', revision: 1 });

    const body = domHarness.installScopedDom();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const origAdd = globalThis.addEventListener;
    const origRemove = globalThis.removeEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn === 'function') {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn as (e: unknown) => void);
      }
      origAdd(type, fn);
    }) as typeof globalThis.addEventListener;
    globalThis.removeEventListener = ((type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn === 'function') {
        listeners.get(type)?.delete(fn as (e: unknown) => void);
      }
      origRemove(type, fn);
    }) as typeof globalThis.removeEventListener;

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderBar = (orgSlug = 'acme') => (
        <QueryClientProvider client={apiState.queryClient}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <TeamworkMobileQuickBar orgSlug={orgSlug} timeZoneOverride="Asia/Ho_Chi_Minh" />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderBar('acme'));
      });

      const input = container.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]');
      expect(input).not.toBeNull();
      await act(async () => {
        if (input) {
          setInputValue(input, 'Goi nha cung cap !p1');
        }
      });

      expect(storage.getItem(mobileQuickBarDraftKey('acme'))).toBe('Goi nha cung cap !p1');

      // Org switch isolates drafts cleanly.
      await act(async () => {
        root.render(renderBar('beta'));
      });
      expect(container.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]')?.value).toBe('');
      await act(async () => {
        root.render(renderBar('acme'));
      });
      expect(container.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]')?.value).toBe(
        'Goi nha cung cap !p1',
      );

      // Simulate going offline.
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { onLine: false },
      });
      await act(async () => {
        for (const fn of listeners.get('offline') ?? []) fn({ type: 'offline' });
      });

      expect(
        container.querySelector('[data-testid="teamwork-mobile-quick-bar-offline"]'),
      ).not.toBeNull();

      // Submitting while offline preserves draft in localStorage and does not call API.
      const form = container.querySelector('[data-testid="teamwork-mobile-quick-bar-form"]');
      await act(async () => {
        form?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      expect(apiState.createTodo).not.toHaveBeenCalled();
      expect(storage.getItem(mobileQuickBarDraftKey('acme'))).toBe('Goi nha cung cap !p1');

      // Simulate reload (unmount + remount fresh tree) while still offline: draft restores cleanly.
      await act(async () => {
        root.unmount();
      });
      const container2 = new FakeDomNode(1, 'div');
      body.appendChild(container2);
      const root2 = createRoot(container2 as unknown as Element);
      domHarness.setMountedRoot(root2);

      await act(async () => {
        root2.render(renderBar('acme'));
      });

      const restoredInput = container2.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]');
      expect(restoredInput?.value).toBe('Goi nha cung cap !p1');
      expect(
        container2.querySelector('[data-testid="teamwork-mobile-quick-bar-offline"]'),
      ).not.toBeNull();

      // Reconnect online and submit: calls client.notes.todos.create and clears draft.
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        writable: true,
        value: { onLine: true },
      });
      await act(async () => {
        for (const fn of listeners.get('online') ?? []) fn({ type: 'online' });
      });
      expect(
        container2.querySelector('[data-testid="teamwork-mobile-quick-bar-offline"]'),
      ).toBeNull();

      const form2 = container2.querySelector('[data-testid="teamwork-mobile-quick-bar-form"]');
      await act(async () => {
        form2?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });

      expect(apiState.createTodo).toHaveBeenCalledTimes(1);
      expect(apiState.createTodo).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Goi nha cung cap',
          priority: 1,
        }),
      );
      expect(storage.getItem(mobileQuickBarDraftKey('acme'))).toBeNull();
      expect(container2.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]')?.value).toBe(
        '',
      );

      // Clear draft button removes saved draft cleanly.
      const input2 = container2.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]');
      await act(async () => {
        if (input2) setInputValue(input2, 'Temporary note');
      });
      expect(storage.getItem(mobileQuickBarDraftKey('acme'))).toBe('Temporary note');
      const clearBtn = container2.querySelector('[data-testid="teamwork-mobile-quick-bar-clear"]');
      expect(clearBtn).not.toBeNull();
      await act(async () => {
        clearBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(storage.getItem(mobileQuickBarDraftKey('acme'))).toBeNull();
      expect(container2.querySelector('[data-testid="teamwork-mobile-quick-bar-input"]')?.value).toBe(
        '',
      );
    } finally {
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    }
  });

  it('maintains VI and EN i18n parity for myWork.mobileQuickBar with zero em/en dashes', () => {
    const viGroup = viMessages.myWork.mobileQuickBar;
    const enGroup = enMessages.myWork.mobileQuickBar;
    expect(Object.keys(viGroup).sort()).toEqual(Object.keys(enGroup).sort());

    for (const key of Object.keys(viGroup) as Array<keyof typeof viGroup>) {
      expect(viGroup[key]).not.toMatch(/[\u2013\u2014]/);
      expect(enGroup[key]).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
