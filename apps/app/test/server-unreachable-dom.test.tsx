// SPDX-License-Identifier: AGPL-3.0-only
// The reconnect screen: brand heading, manual retry and bounded automatic recovery (#14108).
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { RECONNECT_INTERVAL_MS, RECONNECT_MAX_ATTEMPTS, ServerUnreachable } = await import('../src/components/server-unreachable.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

describe('ServerUnreachable (#14108)', () => {
  const harness = createScopedDomHarness();
  const reload = vi.fn();
  const fetchMock = vi.fn<typeof fetch>();
  const visibilityListeners = new Set<() => void>();
  let root: ReturnType<typeof createRoot>;

  const down = async () => new Response('', { status: 502 });
  const up = async () => new Response('{"authUrl":"https://auth.example.test"}', { status: 200 });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    reload.mockReset();
    fetchMock.mockReset();
    fetchMock.mockImplementation(down);
    vi.stubGlobal('fetch', fetchMock);
    visibilityListeners.clear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await harness.teardownScopedDom();
    vi.unstubAllGlobals();
    setActiveLocale('vi');
  });

  async function mount(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = harness.installScopedDom();
    const doc = globalThis.document as unknown as {
      hidden: boolean;
      addEventListener?: (type: string, fn: () => void, opts?: unknown) => void;
      removeEventListener?: (type: string, fn: () => void, opts?: unknown) => void;
    };
    const add = doc.addEventListener?.bind(doc);
    const remove = doc.removeEventListener?.bind(doc);
    doc.hidden = false;
    doc.addEventListener = (type, fn, opts) => {
      if (type === 'visibilitychange') visibilityListeners.add(fn);
      else add?.(type, fn, opts);
    };
    doc.removeEventListener = (type, fn, opts) => {
      if (type === 'visibilitychange') visibilityListeners.delete(fn);
      else remove?.(type, fn, opts);
    };
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <I18nProvider>
          <ServerUnreachable reload={reload} />
        </I18nProvider>,
      );
    });
    return container;
  }

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  async function setHidden(hidden: boolean): Promise<void> {
    await act(async () => {
      (globalThis.document as unknown as { hidden: boolean }).hidden = hidden;
      for (const listener of visibilityListeners) listener();
    });
  }

  async function pressRetry(container: FakeDomNode): Promise<void> {
    await act(async () => {
      container.querySelector('button')?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  it.each([
    ['vi', 'Không kết nối được máy chủ Ludy', 'Thử lại ngay', 'Đang tự động kết nối lại...'],
    ['en', 'Cannot reach the Ludy server', 'Retry now', 'Reconnecting automatically...'],
  ] as const)('shows the brand heading, a 44px retry button and the live status in %s', async (locale, heading, retry, status) => {
    const container = await mount(locale);
    expect(container.querySelector('h1')?.textContent).toBe(heading);
    const button = container.querySelector('button');
    expect(button?.textContent).toBe(retry);
    expect(button?.getAttribute('class')?.split(' ')).toContain('min-h-11');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(status);
  });

  it('checks at once on a manual retry and reloads only when the server is back', async () => {
    const container = await mount();
    await pressRetry(container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/api/config');
    expect(reload).not.toHaveBeenCalled();

    fetchMock.mockImplementation(up);
    await pressRetry(container);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('says it is checking during a manual retry and ignores a second press', async () => {
    const container = await mount();
    let answer: (response: Response) => void = () => {};
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => (answer = resolve)));
    await pressRetry(container);
    await pressRetry(container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Đang kiểm tra kết nối...');
    await act(async () => {
      answer(new Response('', { status: 503 }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe('Đang tự động kết nối lại...');
  });

  it('reloads by itself once the server is back', async () => {
    await mount();
    await advance(RECONNECT_INTERVAL_MS);
    expect(reload).not.toHaveBeenCalled();
    fetchMock.mockImplementation(up);
    await advance(RECONNECT_INTERVAL_MS);
    expect(reload).toHaveBeenCalledTimes(1);
    await advance(RECONNECT_INTERVAL_MS * 3);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(['<html></html>', 'null', '{"error":"maintenance"}'])('does not reload on a 200 answer that is not the config: %s', async (body) => {
    fetchMock.mockImplementation(async () => new Response(body, { status: 200 }));
    await mount();
    await advance(RECONNECT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it('stops after the last automatic check, and a manual retry starts them again', async () => {
    const container = await mount();
    for (let i = 0; i < RECONNECT_MAX_ATTEMPTS + 3; i++) await advance(RECONNECT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(RECONNECT_MAX_ATTEMPTS);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('Đã ngừng tự động thử lại');
    await pressRetry(container);
    await advance(RECONNECT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(RECONNECT_MAX_ATTEMPTS + 2);
  });

  it('pauses while the tab is hidden and resumes when it is visible', async () => {
    await mount();
    await setHidden(true);
    await advance(RECONNECT_INTERVAL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
    await setHidden(false);
    await advance(RECONNECT_INTERVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clears its timers on unmount', async () => {
    await mount();
    await act(async () => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    expect(visibilityListeners.size).toBe(0);
  });
});
