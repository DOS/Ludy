// SPDX-License-Identifier: AGPL-3.0-only
// The microphone permission page (#10042): unavailable devices, Retry and Close on a denial, serialized requests that
// never leak a track, window.close() fallback and timers cleared on pagehide.
import { describe, expect, it, vi } from 'vitest';
import { bootMicPage, createChromeTabClosers, type MicPageDeps } from '../src/mic.ts';
import { T } from '../src/strings.ts';

interface FakeEl {
  id: string;
  className: string;
  textContent: string | null;
  disabled?: boolean;
  focus?: () => void;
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

  it('denied shows Retry and Close; Retry asks again', async () => {
    let n = 0;
    const getUserMedia = vi.fn(() => (++n === 1 ? Promise.reject(new Error('no')) : new Promise<never>(() => undefined)));
    const { root, deps } = setup({ getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'] });
    bootMicPage(deps);
    await flush();
    expect(status(root)).toBe(T.micDenied);
    click(find(root, 'mic-retry'));
    click(find(root, 'mic-retry'));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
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

  it('stops remaining tracks and keeps Retry functional when track.stop() or getTracks() throws', async () => {
    const secondStop = vi.fn();
    let call = 0;
    const getUserMedia = vi.fn(() => {
      call += 1;
      if (call === 1) {
        return Promise.resolve({
          getTracks: () => [
            {
              stop: () => {
                throw new Error('hardware error');
              },
            },
            { stop: secondStop },
          ],
        });
      }
      if (call === 2) {
        return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      }
      return Promise.resolve({
        getTracks: () => {
          throw new Error('tracks unavailable');
        },
      });
    });

    const { root, deps } = setup({ getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'] });
    const page = bootMicPage(deps);
    await flush();
    expect(secondStop).toHaveBeenCalledTimes(1);
    expect(status(root)).toBe(T.micDone);

    // inFlight was released via finally, so a subsequent request and Retry after denial still run.
    page?.request();
    await flush();
    expect(status(root)).toBe(T.micDenied);
    click(find(root, 'mic-retry'));
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(3);
    expect(status(root)).toBe(T.micDone);

    // Throwing getTracks() also releases inFlight cleanly.
    page?.request();
    await flush();
    expect(getUserMedia).toHaveBeenCalledTimes(4);
  });

  it('still stops remaining tracks when a throwing track resolves after dispose', async () => {
    const secondStop = vi.fn();
    let resolve!: (s: { getTracks: () => Array<{ stop: () => void }> }) => void;
    const { timers, deps } = setup({
      getUserMedia: () => new Promise((r) => (resolve = r)),
    });
    const page = bootMicPage(deps);
    page?.dispose();
    resolve({
      getTracks: () => [
        {
          stop: () => {
            throw new Error('boom');
          },
        },
        { stop: secondStop },
      ],
    });
    await flush();
    expect(secondStop).toHaveBeenCalledTimes(1);
    expect(timers).toHaveLength(0);
  });

  it('fences closeThisTab as single-flight, disables #mic-close while closing, and clears prior timers', async () => {
    let resolveTabId!: (id: number | undefined) => void;
    const currentTabId = vi.fn(() => new Promise<number | undefined>((r) => (resolveTabId = r)));
    const { root, timers, clearTimeout, deps } = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      currentTabId,
    });
    const page = bootMicPage(deps);
    await flush();
    expect(timers).toHaveLength(1);

    // Re-requesting clears the previous close timer before scheduling a new one.
    page?.request();
    await flush();
    expect(clearTimeout).toHaveBeenCalledWith(1);
    expect(timers).toHaveLength(2);

    const closeBtn = find(root, 'mic-close');
    expect(closeBtn).not.toBeNull();
    click(closeBtn);
    expect(closeBtn?.disabled).toBe(true);
    // Double-click and firing the auto-close timer while closing must execute at most once.
    click(closeBtn);
    timers[1]?.();
    expect(currentTabId).toHaveBeenCalledTimes(1);

    resolveTabId(42);
    await flush();
    expect(deps.removeTab).toHaveBeenCalledTimes(1);
    expect(deps.removeTab).toHaveBeenCalledWith(42);

    // Firing a stale timer after successful close also does nothing.
    timers[0]?.();
    await flush();
    expect(currentTabId).toHaveBeenCalledTimes(1);
    expect(deps.removeTab).toHaveBeenCalledTimes(1);
  });

  it('re-enables #mic-close if both removeTab and window.close() throw', async () => {
    const removeTab = vi.fn(async () => {
      throw new Error('remove blocked');
    });
    const { root, win, deps } = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      currentTabId: async () => 12,
      removeTab,
    });
    win.close
      .mockImplementationOnce(() => {
        throw new Error('close blocked');
      })
      .mockImplementationOnce(() => undefined);
    bootMicPage(deps);
    await flush();

    const closeBtn = find(root, 'mic-close');
    click(closeBtn);
    await flush();
    expect(removeTab).toHaveBeenCalledTimes(1);
    expect(win.close).toHaveBeenCalledTimes(1);
    expect(closeBtn?.disabled).toBe(false);

    click(closeBtn);
    await flush();
    expect(removeTab).toHaveBeenCalledTimes(2);
    expect(win.close).toHaveBeenCalledTimes(2);
    expect(closeBtn?.disabled).toBe(true);
  });

  it('re-checks disposed after await currentTabId() so dispose cancels pending tab close', async () => {
    let resolveTabId!: (id: number | undefined) => void;
    const a = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      currentTabId: () => new Promise<number | undefined>((r) => (resolveTabId = r)),
    });
    const pageA = bootMicPage(a.deps);
    await flush();
    click(find(a.root, 'mic-close'));
    pageA?.dispose();
    resolveTabId(9);
    await flush();
    expect(a.deps.removeTab).not.toHaveBeenCalled();
    expect(a.win.close).not.toHaveBeenCalled();

    let rejectTabId!: (err: Error) => void;
    const b = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      currentTabId: () => new Promise<number | undefined>((_, rej) => (rejectTabId = rej)),
    });
    const pageB = bootMicPage(b.deps);
    await flush();
    click(find(b.root, 'mic-close'));
    pageB?.dispose();
    rejectTabId(new Error('tab gone'));
    await flush();
    expect(b.deps.removeTab).not.toHaveBeenCalled();
    expect(b.win.close).not.toHaveBeenCalled();
  });

  it('removes pagehide/beforeunload listeners on dispose and tolerates throwing clearTimeout', async () => {
    const removed: Array<[string, () => void]> = [];
    const added = new Map<string, () => void>();
    const clearTimeout = vi.fn(() => {
      throw new Error('timer error');
    });
    const base = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      clearTimeout,
    });
    const winWithRemove: MicPageDeps['window'] = {
      top: null as unknown,
      close: base.win.close,
      addEventListener: (t, l) => void added.set(t, l),
      removeEventListener: (t, l) => void removed.push([t, l]),
    };
    winWithRemove.top = winWithRemove;
    base.deps.window = winWithRemove;

    const page = bootMicPage(base.deps);
    await flush();
    expect(() => page?.dispose()).not.toThrow();
    expect(clearTimeout).toHaveBeenCalledTimes(1);
    expect(removed).toEqual([
      ['pagehide', added.get('pagehide')],
      ['beforeunload', added.get('beforeunload')],
    ]);

    // Second dispose is idempotent and does not remove listeners twice.
    page?.dispose();
    expect(removed).toHaveLength(2);
  });

  it('maps NotFoundError and DevicesNotFoundError to unavailable and focuses the primary button after mounting', async () => {
    const focusLog: Array<{ id: string; mounted: boolean }> = [];
    const makeFocusDeps = (over: Partial<MicPageDeps>) => {
      const base = setup(over);
      base.deps.document.createElement = () => {
        const element = el();
        element.focus = () => {
          focusLog.push({ id: element.id, mounted: base.root.children.length > 0 && find(base.root, element.id) === element });
        };
        return element as unknown as ReturnType<MicPageDeps['document']['createElement']>;
      };
      return base;
    };

    const notFound = makeFocusDeps({
      getUserMedia: () => Promise.reject(Object.assign(new Error('no mic'), { name: 'NotFoundError' })),
    });
    bootMicPage(notFound.deps);
    await flush();
    expect(status(notFound.root)).toBe(T.micUnavailable);
    expect(find(notFound.root, 'mic-retry')).toBeNull();
    expect(find(notFound.root, 'mic-close')).not.toBeNull();
    expect(focusLog.at(-1)).toEqual({ id: 'mic-close', mounted: true });

    const legacyNotFound = makeFocusDeps({
      getUserMedia: () => {
        throw Object.assign(new Error('no devices'), { name: 'DevicesNotFoundError' });
      },
    });
    bootMicPage(legacyNotFound.deps);
    expect(status(legacyNotFound.root)).toBe(T.micUnavailable);
    expect(find(legacyNotFound.root, 'mic-retry')).toBeNull();
    expect(focusLog.at(-1)).toEqual({ id: 'mic-close', mounted: true });

    const denied = makeFocusDeps({
      getUserMedia: () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })),
    });
    bootMicPage(denied.deps);
    await flush();
    expect(status(denied.root)).toBe(T.micDenied);
    expect(find(denied.root, 'mic-retry')).not.toBeNull();
    expect(focusLog.at(-1)).toEqual({ id: 'mic-retry', mounted: true });

    const granted = makeFocusDeps({
      getUserMedia: async () => ({ getTracks: () => [] }),
    });
    bootMicPage(granted.deps);
    await flush();
    expect(status(granted.root)).toBe(T.micDone);
    expect(focusLog.at(-1)).toEqual({ id: 'mic-close', mounted: true });
  });

  it('fails closed when reading win.top throws SecurityError', () => {
    const getUserMedia = vi.fn();
    const addEventListener = vi.fn();
    const { root, deps } = setup({ getUserMedia: getUserMedia as unknown as MicPageDeps['getUserMedia'] });
    const crossOriginWin: MicPageDeps['window'] = {
      get top(): unknown {
        throw Object.assign(new Error('Blocked a frame with origin'), { name: 'SecurityError' });
      },
      close: vi.fn(),
      addEventListener,
    };
    deps.window = crossOriginWin;

    expect(bootMicPage(deps)).toBeNull();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(root.children).toHaveLength(0);
  });

  it('optional-chains chrome.tabs before falling back to window.close()', async () => {
    const noTabs = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      ...createChromeTabClosers({}),
    });
    bootMicPage(noTabs.deps);
    await flush();
    click(find(noTabs.root, 'mic-close'));
    await flush();
    expect(noTabs.win.close).toHaveBeenCalledTimes(1);

    const noRemove = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      ...createChromeTabClosers({ tabs: { getCurrent: async () => ({ id: 55 }) } }),
    });
    bootMicPage(noRemove.deps);
    await flush();
    click(find(noRemove.root, 'mic-close'));
    await flush();
    expect(noRemove.win.close).toHaveBeenCalledTimes(1);

    const remove = vi.fn(async () => undefined);
    const fullTabs = setup({
      getUserMedia: async () => ({ getTracks: () => [] }),
      ...createChromeTabClosers({ tabs: { getCurrent: async () => ({ id: 88 }), remove } }),
    });
    bootMicPage(fullTabs.deps);
    await flush();
    click(find(fullTabs.root, 'mic-close'));
    await flush();
    expect(remove).toHaveBeenCalledWith(88);
    expect(fullTabs.win.close).not.toHaveBeenCalled();
  });
});
