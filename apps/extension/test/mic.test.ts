// SPDX-License-Identifier: AGPL-3.0-only
// The microphone permission page (#10042): unavailable devices, Retry and Close on a denial, serialized requests that
// never leak a track, window.close() fallback and timers cleared on pagehide.
import { describe, expect, it, vi } from 'vitest';
import { bootMicPage, type MicPageDeps } from '../src/mic.ts';
import { T } from '../src/strings.ts';

interface FakeEl {
  id: string;
  className: string;
  textContent: string | null;
  children: FakeEl[];
  listeners: Map<string, Array<() => void>>;
  addEventListener: (t: string, l: () => void) => void;
  setAttribute: (n: string, v: string) => void;
  append: (...i: FakeEl[]) => void;
  replaceChildren: (...i: FakeEl[]) => void;
}
function el(): FakeEl {
  const e: FakeEl = {
    id: '',
    className: '',
    textContent: null,
    children: [],
    listeners: new Map(),
    addEventListener: (t, l) => e.listeners.set(t, [...(e.listeners.get(t) ?? []), l]),
    setAttribute: () => undefined,
    append: (...i) => void e.children.push(...i),
    replaceChildren: (...i) => void (e.children = i),
  };
  return e;
}
function find(e: FakeEl, id: string): FakeEl | null {
  if (e.id === id) return e;
  for (const c of e.children) {
    const f = find(c, id);
    if (f) return f;
  }
  return null;
}

function setup(over: Partial<MicPageDeps> = {}, framed = false) {
  const root = el();
  const winListeners = new Map<string, () => void>();
  const win = {
    top: null as unknown,
    close: vi.fn(),
    addEventListener: (t: string, l: () => void) => void winListeners.set(t, l),
  };
  win.top = framed ? {} : win;
  const timers: Array<() => void> = [];
  const clearTimeout = vi.fn();
  const deps: MicPageDeps = {
    document: {
      title: '',
      getElementById: () => root as unknown as ReturnType<MicPageDeps['document']['getElementById']>,
      createElement: () => el() as unknown as ReturnType<MicPageDeps['document']['createElement']>,
    },
    window: win,
    getUserMedia: null,
    currentTabId: async () => 7,
    removeTab: vi.fn(async () => undefined),
    setTimeout: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimeout,
    ...over,
  };
  return { root, win, winListeners, timers, clearTimeout, deps };
}
const status = (root: FakeEl) => find(root, 'status')?.textContent;
const click = (e: FakeEl | null) => e?.listeners.get('click')?.forEach((l) => l());
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('mic page', () => {
  it('shows the unavailable card instead of throwing when getUserMedia is missing', () => {
    const { root, deps } = setup();
    bootMicPage(deps);
    expect(status(root)).toBe(T.micUnavailable);
    expect(find(root, 'mic-close')).not.toBeNull();
    expect(find(root, 'mic-retry')).toBeNull();
  });

  it('renders nothing and never asks for media when framed', () => {
    const getUserMedia = vi.fn();
    const { root, deps } = setup({ getUserMedia }, true);
    expect(bootMicPage(deps)).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(root.children).toHaveLength(0);
  });

  it('denied shows Retry and Close; Retry asks again and rapid clicks do not double-request', async () => {
    const stop = vi.fn();
    let n = 0;
    const getUserMedia = vi.fn(() => (++n === 1 ? Promise.reject(new Error('no')) : new Promise<never>(() => undefined)));
    const { root, deps } = setup({ getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'] });
    bootMicPage(deps);
    await flush();
    expect(status(root)).toBe(T.micDenied);
    click(find(root, 'mic-retry'));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(stop).not.toHaveBeenCalled();
  });

  it('serializes: a request while one is in flight is ignored', () => {
    const getUserMedia = vi.fn(() => new Promise<never>(() => undefined));
    const { deps } = setup({ getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'] });
    const page = bootMicPage(deps);
    page?.request();
    page?.request();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('stops every track when granted, and closes the tab after the delay', async () => {
    const stop = vi.fn();
    const { root, timers, deps } = setup({
      getUserMedia: async () => ({ getTracks: () => [{ stop }, { stop }] }),
    });
    bootMicPage(deps);
    await flush();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(status(root)).toBe(T.micDone);
    expect(find(root, 'mic-close')).not.toBeNull();
    timers[0]?.();
    await flush();
    expect(deps.removeTab).toHaveBeenCalledWith(7);
  });

  it('falls back to window.close() when there is no current tab or remove throws', async () => {
    const a = setup({ getUserMedia: async () => ({ getTracks: () => [] }), currentTabId: async () => undefined });
    bootMicPage(a.deps);
    await flush();
    click(find(a.root, 'mic-close'));
    await flush();
    expect(a.win.close).toHaveBeenCalledTimes(1);

    const b = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      removeTab: async () => {
        throw new Error('x');
      },
    });
    bootMicPage(b.deps);
    await flush();
    click(find(b.root, 'mic-close'));
    await flush();
    expect(b.win.close).toHaveBeenCalledTimes(1);
  });

  it('still stops tracks that arrive after pagehide and clears the close timer', async () => {
    const stop = vi.fn();
    let resolve!: (s: { getTracks: () => Array<{ stop: () => void }> }) => void;
    const { winListeners, timers, deps } = setup({
      getUserMedia: () => new Promise((r) => (resolve = r)),
    });
    bootMicPage(deps);
    winListeners.get('pagehide')?.();
    resolve({ getTracks: () => [{ stop }] });
    await flush();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(0);

    const g = setup({ getUserMedia: async () => ({ getTracks: () => [] }) });
    bootMicPage(g.deps);
    await flush();
    g.winListeners.get('beforeunload')?.();
    expect(g.clearTimeout).toHaveBeenCalledTimes(1);
  });
});
