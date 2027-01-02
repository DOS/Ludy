// SPDX-License-Identifier: AGPL-3.0-only
// Bounded desktop sidebar resize helpers, persistence, keyboard stepping, and accessible separator tests (#14472).
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SIDEBAR_RESIZE_LARGE_STEP_PX,
  SIDEBAR_RESIZE_STEP_PX,
  clampSidebarWidth,
  computeMaxSidebarWidth,
  nextSidebarWidthForKey,
  parseStoredSidebarWidth,
  readStoredSidebarWidth,
  resetStoredSidebarWidth,
  sidebarWidthStorageKey,
  useResizableSidebar,
  writeStoredSidebarWidth,
} from '../src/lib/resizable-sidebar.ts';
import { SidebarResizeHandle } from '../src/components/sidebar-resize-handle.tsx';

class MemoryStorage {
  readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  clear(): void {
    this.values.clear();
  }
}

const BOUNDS = { minWidth: 180, defaultWidth: 224, maxWidth: 360 } as const;

beforeEach(() => {
  vi.unstubAllGlobals();
  resetStoredSidebarWidth();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetStoredSidebarWidth();
});

describe('clampSidebarWidth & parseStoredSidebarWidth (#14472)', () => {
  it('clamps values strictly within [minWidth, maxWidth] and rounds to integers', () => {
    expect(clampSidebarWidth(100, 180, 360, 224)).toBe(180);
    expect(clampSidebarWidth(500, 180, 360, 224)).toBe(360);
    expect(clampSidebarWidth(249.6, 180, 360, 224)).toBe(250);
    expect(clampSidebarWidth(Number.NaN, 180, 360, 224)).toBe(224);
    expect(clampSidebarWidth(Number.POSITIVE_INFINITY, 180, 360, 224)).toBe(224);
    expect(clampSidebarWidth(100, 300, 200, 224)).toBe(300);
  });

  it('parses valid stored numbers, clamps out-of-range values, and falls back on malformed strings', () => {
    expect(parseStoredSidebarWidth('280', BOUNDS)).toBe(280);
    expect(parseStoredSidebarWidth('120', BOUNDS)).toBe(180);
    expect(parseStoredSidebarWidth('999', BOUNDS)).toBe(360);
    expect(parseStoredSidebarWidth(' 245.4 ', BOUNDS)).toBe(245);
    expect(parseStoredSidebarWidth(null, BOUNDS)).toBe(224);
    expect(parseStoredSidebarWidth('', BOUNDS)).toBe(224);
    expect(parseStoredSidebarWidth('224px', BOUNDS)).toBe(224);
    expect(parseStoredSidebarWidth('abc', BOUNDS)).toBe(224);
  });
});

describe('localStorage persistence & reset (#14472)', () => {
  it('persists clamped widths per sidebar key, deletes key at default width, and wipes all keys on reset', () => {
    const store = new MemoryStorage();
    expect(readStoredSidebarWidth('shell-secondary', BOUNDS, store)).toBe(224);

    expect(writeStoredSidebarWidth('shell-secondary', 290, BOUNDS, store)).toBe(290);
    expect(store.getItem(sidebarWidthStorageKey('shell-secondary'))).toBe('290');
    expect(readStoredSidebarWidth('shell-secondary', BOUNDS, store)).toBe(290);

    // Other sidebar keys remain independent.
    expect(writeStoredSidebarWidth('calendar-filters', 310, { minWidth: 200, defaultWidth: 240, maxWidth: 360 }, store)).toBe(310);
    expect(readStoredSidebarWidth('calendar-filters', { minWidth: 200, defaultWidth: 240, maxWidth: 360 }, store)).toBe(310);

    // Out-of-bounds write clamps cleanly.
    expect(writeStoredSidebarWidth('shell-secondary', 999, BOUNDS, store)).toBe(360);
    expect(store.getItem(sidebarWidthStorageKey('shell-secondary'))).toBe('360');

    // Resetting back to default removes the key to keep localStorage tidy.
    expect(writeStoredSidebarWidth('shell-secondary', 224, BOUNDS, store)).toBe(224);
    expect(store.getItem(sidebarWidthStorageKey('shell-secondary'))).toBeNull();

    // Unrelated keys survive global sidebar-width reset.
    store.setItem('ludy-theme', 'dark');
    resetStoredSidebarWidth(undefined, store);
    expect(store.getItem(sidebarWidthStorageKey('calendar-filters'))).toBeNull();
    expect(store.getItem('ludy-theme')).toBe('dark');
  });

  it('falls back gracefully to in-memory width when localStorage throws on read or write', () => {
    const throwingStore = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
      removeItem: () => {
        throw new Error('quota exceeded');
      },
    };
    vi.stubGlobal('window', { localStorage: throwingStore });
    expect(readStoredSidebarWidth('vy-threads', BOUNDS)).toBe(224);
    expect(() => writeStoredSidebarWidth('vy-threads', 300, BOUNDS)).not.toThrow();
    expect(readStoredSidebarWidth('vy-threads', BOUNDS)).toBe(300);
    expect(() => resetStoredSidebarWidth('vy-threads')).not.toThrow();
    expect(readStoredSidebarWidth('vy-threads', BOUNDS)).toBe(224);
  });
});

describe('nextSidebarWidthForKey (#14472)', () => {
  it('supports ArrowLeft/ArrowRight (+/-16px, Shift +/-32px), Home, and End with clamping', () => {
    expect(nextSidebarWidthForKey('ArrowRight', false, 224, BOUNDS, 'left')).toBe(224 + SIDEBAR_RESIZE_STEP_PX);
    expect(nextSidebarWidthForKey('ArrowLeft', false, 224, BOUNDS, 'left')).toBe(224 - SIDEBAR_RESIZE_STEP_PX);
    expect(nextSidebarWidthForKey('ArrowRight', true, 224, BOUNDS, 'left')).toBe(224 + SIDEBAR_RESIZE_LARGE_STEP_PX);
    expect(nextSidebarWidthForKey('ArrowLeft', true, 224, BOUNDS, 'left')).toBe(224 - SIDEBAR_RESIZE_LARGE_STEP_PX);
    expect(nextSidebarWidthForKey('Home', false, 280, BOUNDS, 'left')).toBe(180);
    expect(nextSidebarWidthForKey('End', false, 200, BOUNDS, 'left')).toBe(360);
    expect(nextSidebarWidthForKey('ArrowRight', true, 350, BOUNDS, 'left')).toBe(360);
    expect(nextSidebarWidthForKey('ArrowLeft', true, 190, BOUNDS, 'left')).toBe(180);
    expect(nextSidebarWidthForKey('ArrowRight', false, 224, BOUNDS, 'right')).toBe(224 - SIDEBAR_RESIZE_STEP_PX);
    expect(nextSidebarWidthForKey('Enter', false, 224, BOUNDS, 'left')).toBeNull();
  });
});

describe('SidebarResizeHandle SSR & accessibility (#14472)', () => {
  it('renders vertical separator with complete ARIA range metadata and keyboard focusability', () => {
    vi.stubGlobal('window', undefined);

    function Probe() {
      const controller = useResizableSidebar({
        id: 'shell-secondary',
        minWidth: 180,
        defaultWidth: 224,
        maxWidth: 360,
      });
      return createElement(SidebarResizeHandle, {
        controller,
        label: 'Resize navigation sidebar',
        breakpoint: 'md',
      });
    }

    const html = renderToStaticMarkup(createElement(Probe));
    expect(html).toContain('role="separator"');
    expect(html).toContain('aria-orientation="vertical"');
    expect(html).toContain('aria-label="Resize navigation sidebar"');
    expect(html).toContain('aria-valuemin="180"');
    expect(html).toContain('aria-valuemax="360"');
    expect(html).toContain('aria-valuenow="224"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('data-testid="sidebar-resize-handle-shell-secondary"');
    expect(html).toContain('md:flex');
    expect(html).toContain('w-2');
    expect(html).toContain('cursor-col-resize');
  });
});

describe('messenger desktop collapse state & storage sync (#14472)', () => {
  it('persists Messenger desktop collapsed state independently, syncs cross-tab, and handles storage failures', async () => {
    const store = new MemoryStorage();
    const listeners = new Map<string, Set<(event: Event) => void>>();
    vi.stubGlobal('window', {
      localStorage: store,
      addEventListener: (type: string, fn: (event: Event) => void) => {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });
    vi.resetModules();
    const rail = await import('../src/lib/sidebar-rail.ts');

    expect(rail.isMessengerPath('/acme/messenger')).toBe(true);
    expect(rail.isMessengerPath('/o/acme/messenger/ch-1')).toBe(true);
    expect(rail.isMessengerPath('/acme/mail')).toBe(false);

    expect(rail.readMessengerSidebarCollapsed()).toBe(false);
    rail.setMessengerSidebarCollapsed(true);
    expect(store.getItem(rail.MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('1');
    expect(rail.readSidebarCollapsed()).toBe(false);

    let fired = 0;
    const stop = rail.subscribeMessengerSidebarCollapsed(() => {
      fired += 1;
    });
    store.removeItem(rail.MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY);
    for (const fn of listeners.get('storage') ?? []) {
      fn({ key: rail.MESSENGER_SIDEBAR_COLLAPSED_STORAGE_KEY, newValue: null, storageArea: store } as unknown as Event);
    }
    expect(fired).toBe(1);
    expect(rail.readMessengerSidebarCollapsed()).toBe(false);
    stop();
  });

  it('syncs resizable sidebar widths across tabs and respects pointer/Escape/blur guards', async () => {
    const store = new MemoryStorage();
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const bodyStyle = { cursor: '', userSelect: '' };
    vi.stubGlobal('document', { body: { style: bodyStyle } });
    vi.stubGlobal('window', {
      localStorage: store,
      addEventListener: (type: string, fn: (event: Event) => void) => {
        let set = listeners.get(type);
        if (!set) listeners.set(type, (set = new Set()));
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (event: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });

    const { renderToString } = await import('react-dom/server');
    const mod = await import('../src/lib/resizable-sidebar.ts');
    let captured: ReturnType<typeof mod.useResizableSidebar> | null = null;
    function Capture() {
      captured = mod.useResizableSidebar({
        id: 'messenger-channels',
        minWidth: 180,
        defaultWidth: 224,
        maxWidth: 320,
      });
      return null;
    }
    renderToString(createElement(Capture));
    expect(captured).not.toBeNull();

    // Multi-touch non-primary pointer is ignored.
    const setPointerCapture = vi.fn();
    const releasePointerCapture = vi.fn();
    captured!.onPointerDown({
      button: 0,
      isPrimary: false,
      pointerId: 2,
      clientX: 224,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, releasePointerCapture },
    } as unknown as import('react').PointerEvent<HTMLElement>);
    expect(setPointerCapture).not.toHaveBeenCalled();

    // Primary drag updates in-memory during move and persists once on pointerup.
    const setItemSpy = vi.spyOn(store, 'setItem');
    captured!.onPointerDown({
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 224,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, releasePointerCapture, hasPointerCapture: () => true },
    } as unknown as import('react').PointerEvent<HTMLElement>);
    expect(setPointerCapture).toHaveBeenCalledWith(1);
    expect(bodyStyle.cursor).toBe('col-resize');
    expect(bodyStyle.userSelect).toBe('none');

    const emit = (type: string, event: Event) => {
      for (const fn of Array.from(listeners.get(type) ?? [])) fn(event);
    };

    // Wrong pointerId is ignored.
    emit('pointermove', { pointerId: 99, clientX: 500 } as unknown as Event);
    expect(mod.readStoredSidebarWidth('messenger-channels', { minWidth: 180, defaultWidth: 224, maxWidth: 320 })).toBe(224);

    // Real move updates memory only (no sync localStorage churn during move).
    emit('pointermove', { pointerId: 1, clientX: 290 } as unknown as Event);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(mod.readStoredSidebarWidth('messenger-channels', { minWidth: 180, defaultWidth: 224, maxWidth: 320 })).toBe(290);

    // pointerup commits once and restores body style.
    emit('pointerup', { pointerId: 1, clientX: 290 } as unknown as Event);
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(store.getItem(mod.sidebarWidthStorageKey('messenger-channels'))).toBe('290');
    expect(releasePointerCapture).toHaveBeenCalledWith(1);
    expect(bodyStyle.cursor).toBe('');
    expect(bodyStyle.userSelect).toBe('');

    // Starting another drag and pressing Escape stops propagation and reverts width.
    captured!.onPointerDown({
      button: 0,
      isPrimary: true,
      pointerId: 3,
      clientX: 290,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, releasePointerCapture, hasPointerCapture: () => true },
    } as unknown as import('react').PointerEvent<HTMLElement>);
    emit('pointermove', { pointerId: 3, clientX: 340 } as unknown as Event);
    const stopPropagation = vi.fn();
    emit('keydown', { key: 'Escape', preventDefault: vi.fn(), stopPropagation } as unknown as Event);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(store.getItem(mod.sidebarWidthStorageKey('messenger-channels'))).toBe('290');
    expect(bodyStyle.cursor).toBe('');

    // Losing window focus cancels an active drag cleanly.
    captured!.onPointerDown({
      button: 0,
      isPrimary: true,
      pointerId: 4,
      clientX: 290,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, releasePointerCapture, hasPointerCapture: () => true },
    } as unknown as import('react').PointerEvent<HTMLElement>);
    emit('pointermove', { pointerId: 4, clientX: 330 } as unknown as Event);
    emit('blur', {} as Event);
    expect(store.getItem(mod.sidebarWidthStorageKey('messenger-channels'))).toBe('290');
    expect(bodyStyle.cursor).toBe('');

    // Modifier keys (Alt/Ctrl/Meta) on separator do not hijack browser navigation shortcuts.
    const preventDefault = vi.fn();
    for (const modifier of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }] as const) {
      captured!.onKeyDown({
        key: 'ArrowLeft',
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        defaultPrevented: false,
        preventDefault,
        ...modifier,
      } as unknown as import('react').KeyboardEvent<HTMLElement>);
    }
    expect(preventDefault).not.toHaveBeenCalled();

    // No-move click on handle does not clobber a saved width larger than a temporary narrow cap.
    store.setItem(mod.sidebarWidthStorageKey('vy-threads'), '360');
    let capped: ReturnType<typeof mod.useResizableSidebar> | null = null;
    function CaptureCapped() {
      capped = mod.useResizableSidebar({
        id: 'vy-threads',
        minWidth: 200,
        defaultWidth: 244,
        maxWidth: 244,
      });
      return null;
    }
    renderToString(createElement(CaptureCapped));
    expect(capped!.width).toBe(244);
    const removeSpy = vi.spyOn(store, 'removeItem');
    setItemSpy.mockClear();
    capped!.onPointerDown({
      button: 0,
      isPrimary: true,
      pointerId: 5,
      clientX: 244,
      preventDefault: vi.fn(),
      currentTarget: { setPointerCapture, releasePointerCapture, hasPointerCapture: () => true },
    } as unknown as import('react').PointerEvent<HTMLElement>);
    emit('pointerup', { pointerId: 5, clientX: 244 } as unknown as Event);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(store.getItem(mod.sidebarWidthStorageKey('vy-threads'))).toBe('360');

    // Viewport cap helper protects main content width on compact screens.
    expect(computeMaxSidebarWidth(1024, 200 + 340 + 300, 180, 360)).toBe(184);
    expect(computeMaxSidebarWidth(768, 76 + 360, 180, 360)).toBe(332);
    expect(computeMaxSidebarWidth(600, 200 + 340 + 300, 180, 360)).toBe(180);
    expect(computeMaxSidebarWidth(1440, 200 + 340 + 300, 180, 360)).toBe(360);
  });
});
