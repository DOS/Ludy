// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for ReviewChecklistCard (#12433):
// 1. Disables "Thêm mục" and "Lưu danh sách" while social.reviewChecklist.list is pending or errored so an admin on
//    a slow or failed network cannot start a draft from [] and overwrite existing saved items.
// 2. Preserves an admin's newly added draft item across background query refetches once loaded.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type ChecklistResponse = {
  items: Array<{ id: string; connectionId: string | null; position: number; label: string }>;
};

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  fetchChecklist: async (): Promise<ChecklistResponse> => ({ items: [] }),
  setCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: args?.input !== undefined && Object.keys(args.input as object).length > 0 ? [...path, args.input] : path,
            queryFn: async () => {
              if (path.join('.') === 'social.reviewChecklist.list') return state.fetchChecklist();
              return [];
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      social: {
        reviewChecklist: {
          set: async (input: Record<string, unknown>) => {
            state.setCalls.push(input);
            return { items: [] };
          },
        },
      },
    },
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Install scoped DOM with `oninput` and `onchange` before loading react-dom/client so React 19 tracks form input events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ReviewChecklistCard } = await import('../src/components/social-review-checklist.tsx');

const CHANNELS = [{ id: '10000000-0000-4000-8000-000000000001', provider: 'sandbox', displayName: 'Trang thử' }] as const;
const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter?.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

describe('ReviewChecklistCard slow-network and draft stability (#12433)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.qc.clear();
    state.setCalls = [];
    state.fetchChecklist = async () => ({ items: [] });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
    for (let i = 0; i < maxAttempts; i += 1) {
      if (predicate()) return;
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 2));
      });
    }
    throw new Error(`Timed out waiting for: ${label}`);
  }

  function mountCard() {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return { container, root };
  }

  it('disables Thêm mục until the saved checklist loads, then appends without losing saved items or dropping drafts on refetch', async () => {
    let resolveInitial!: (value: ChecklistResponse) => void;
    let callCount = 0;
    state.fetchChecklist = () => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<ChecklistResponse>((resolve) => {
          resolveInitial = resolve;
        });
      }
      return Promise.resolve({
        items: [{ id: 'c1', connectionId: null, position: 0, label: 'Đã soát chính tả' }],
      });
    };

    const { container, root } = mountCard();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <ReviewChecklistCard channels={CHANNELS} canEdit />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const addButton = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.reviewChecklist.add);
    const saveButton = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.reviewChecklist.save);

    // While the initial checklist query is pending, both Add and Save stay disabled.
    expect(addButton()?.hasAttribute('disabled')).toBe(true);
    expect(saveButton()?.hasAttribute('disabled')).toBe(true);

    // Resolve the initial query with an existing saved item.
    await act(async () => {
      resolveInitial({
        items: [{ id: 'c1', connectionId: null, position: 0, label: 'Đã soát chính tả' }],
      });
    });

    await waitUntil(() => addButton()?.hasAttribute('disabled') === false, 'Add button enabled after load');
    expect(container.querySelectorAll('input').map((i) => i.getAttribute('aria-label'))).toEqual(['Mục 1']);
    expect(container.querySelectorAll('input')[0]?.value).toBe('Đã soát chính tả');

    // Click Thêm mục: appends Mục 2 while keeping Mục 1 intact.
    await act(async () => {
      addButton()!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    await waitUntil(() => container.querySelectorAll('input').length === 2, 'second checklist input rendered');
    expect(container.querySelectorAll('input').map((i) => i.getAttribute('aria-label'))).toEqual(['Mục 1', 'Mục 2']);
    expect(container.querySelectorAll('input')[0]?.value).toBe('Đã soát chính tả');
    expect(container.querySelectorAll('input')[1]?.value).toBe('');

    // A background query refetch must not discard the user's added draft item.
    await act(async () => {
      await state.qc.invalidateQueries({ queryKey: ['social', 'reviewChecklist', 'list'] });
    });
    expect(callCount).toBe(2);
    expect(container.querySelectorAll('input').map((i) => i.getAttribute('aria-label'))).toEqual(['Mục 1', 'Mục 2']);
  });

  it('keeps Thêm mục disabled and shows the error when the checklist query fails', async () => {
    state.fetchChecklist = () => Promise.reject(new Error('network timeout'));

    const { container, root } = mountCard();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <ReviewChecklistCard channels={CHANNELS} canEdit />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await waitUntil(() => container.textContent.includes('network timeout'), 'error text rendered');
    const addButton = container
      .querySelectorAll('button')
      .find((b) => b.textContent.trim() === viMessages.social.reviewChecklist.add);
    expect(addButton?.hasAttribute('disabled')).toBe(true);
  });

  it('keeps Thêm mục and Lưu danh sách enabled when a background refetch fails after initial load', async () => {
    let callCount = 0;
    state.fetchChecklist = () => {
      callCount += 1;
      if (callCount === 1) {
        return Promise.resolve({
          items: [{ id: 'c1', connectionId: null, position: 0, label: 'Đã soát chính tả' }],
        });
      }
      return Promise.reject(new Error('transient refresh failure'));
    };

    const { container, root } = mountCard();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            <ReviewChecklistCard channels={CHANNELS} canEdit />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const addButton = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.reviewChecklist.add);
    const saveButton = () =>
      container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.social.reviewChecklist.save);

    await waitUntil(() => addButton()?.hasAttribute('disabled') === false, 'Add button enabled');

    await act(async () => {
      addButton()!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await waitUntil(() => container.querySelectorAll('input').length === 2, 'second input added');

    await act(async () => {
      setInputValue(container.querySelectorAll('input')[1]!, 'Liên kết mở được');
    });
    expect(container.querySelectorAll('input')[1]?.value).toBe('Liên kết mở được');

    // Trigger a failing background refetch after initial data was already loaded.
    await act(async () => {
      await state.qc.invalidateQueries({ queryKey: ['social', 'reviewChecklist', 'list'] });
    });
    await waitUntil(() => container.textContent.includes('transient refresh failure'), 'refetch error shown');

    expect(addButton()?.hasAttribute('disabled')).toBe(false);
    expect(saveButton()?.hasAttribute('disabled')).toBe(false);

    const form = container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      form!.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => state.setCalls.length === 1, 'checklist saved despite background refetch error');
    expect(state.setCalls[0]).toEqual({
      items: [
        { connectionId: null, label: 'Đã soát chính tả' },
        { connectionId: null, label: 'Liên kết mở được' },
      ],
    });
  });
});
