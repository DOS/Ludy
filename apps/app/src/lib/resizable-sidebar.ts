// SPDX-License-Identifier: AGPL-3.0-only
// Bounded desktop sidebar drag-to-resize state and helpers (#14472):
// pure clamping, localStorage persistence (clamped on load, graceful storage fallback),
// cross-tab sync, pointer-capture dragging, and keyboard resize stepping.
import { useCallback, useEffect, useRef, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

export const SIDEBAR_WIDTH_STORAGE_PREFIX = 'ludy-sidebar-width:';
export const DEFAULT_SIDEBAR_MIN_WIDTH = 180;
export const DEFAULT_SIDEBAR_DEFAULT_WIDTH = 224;
export const DEFAULT_SIDEBAR_MAX_WIDTH = 360;
export const SIDEBAR_RESIZE_STEP_PX = 16;
export const SIDEBAR_RESIZE_LARGE_STEP_PX = 32;

export type SidebarResizeSide = 'left' | 'right';

export interface SidebarWidthBounds {
  minWidth: number;
  maxWidth: number;
  defaultWidth: number;
}

export interface SidebarStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

interface SidebarStoreEntry {
  memoryWidth: number | null;
  storageWriteFailed: boolean;
  listeners: Set<() => void>;
}

const entries = new Map<string, SidebarStoreEntry>();
const draggingState = new Map<string, boolean>();
const draggingListeners = new Map<string, Set<() => void>>();
let stopStorageListener: (() => void) | null = null;

function localStorageOrNull(): SidebarStorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function getEntry(id: string): SidebarStoreEntry {
  let entry = entries.get(id);
  if (!entry) {
    entry = { memoryWidth: null, storageWriteFailed: false, listeners: new Set() };
    entries.set(id, entry);
  }
  return entry;
}

function notifyEntry(id: string): void {
  const entry = entries.get(id);
  if (!entry) return;
  for (const listener of entry.listeners) listener();
}

function notifyDragging(id: string): void {
  const listeners = draggingListeners.get(id);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function setDragging(id: string, next: boolean): void {
  const prev = draggingState.get(id) ?? false;
  if (prev === next) return;
  draggingState.set(id, next);
  notifyDragging(id);
}

function readDragging(id: string): boolean {
  return draggingState.get(id) ?? false;
}

function subscribeDragging(id: string, listener: () => void): () => void {
  let set = draggingListeners.get(id);
  if (!set) {
    set = new Set();
    draggingListeners.set(id, set);
  }
  set.add(listener);
  return () => {
    const current = draggingListeners.get(id);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) draggingListeners.delete(id);
  };
}

export function sidebarWidthStorageKey(id: string): string {
  return `${SIDEBAR_WIDTH_STORAGE_PREFIX}${id}`;
}

export function clampSidebarWidth(value: number, minWidth: number, maxWidth: number, fallback: number): number {
  const safeMin = Number.isFinite(minWidth) ? Math.round(Math.max(0, minWidth)) : DEFAULT_SIDEBAR_MIN_WIDTH;
  const safeMax = Number.isFinite(maxWidth) ? Math.round(Math.max(safeMin, maxWidth)) : Math.max(safeMin, DEFAULT_SIDEBAR_MAX_WIDTH);
  const safeFallback = Number.isFinite(fallback) ? Math.round(fallback) : safeMin;
  const clampedFallback = Math.max(safeMin, Math.min(safeMax, safeFallback));
  if (!Number.isFinite(value)) return clampedFallback;
  return Math.max(safeMin, Math.min(safeMax, Math.round(value)));
}

export function computeMaxSidebarWidth(
  viewportWidth: number,
  reservedWidth: number,
  minWidth: number = DEFAULT_SIDEBAR_MIN_WIDTH,
  hardMaxWidth: number = DEFAULT_SIDEBAR_MAX_WIDTH,
): number {
  const safeMin = Math.max(0, Math.round(minWidth));
  const safeHardMax = Math.max(safeMin, Math.round(hardMaxWidth));
  if (!Number.isFinite(viewportWidth) || viewportWidth <= 0) return safeHardMax;
  const safeReserved = Number.isFinite(reservedWidth) ? Math.max(0, reservedWidth) : 0;
  return Math.max(safeMin, Math.min(safeHardMax, Math.floor(viewportWidth - safeReserved)));
}

export function parseStoredSidebarWidth(raw: string | null | undefined, bounds: SidebarWidthBounds): number {
  const fallback = clampSidebarWidth(bounds.defaultWidth, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) return fallback;
  return clampSidebarWidth(parsed, bounds.minWidth, bounds.maxWidth, fallback);
}

export function readStoredSidebarWidth(
  id: string,
  bounds: SidebarWidthBounds,
  storage?: SidebarStorageLike | null,
): number {
  const entry = getEntry(id);
  const fallback = clampSidebarWidth(bounds.defaultWidth, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
  if (storage === undefined && entry.storageWriteFailed && entry.memoryWidth !== null) {
    return clampSidebarWidth(entry.memoryWidth, bounds.minWidth, bounds.maxWidth, fallback);
  }
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (!store) {
    return entry.memoryWidth !== null
      ? clampSidebarWidth(entry.memoryWidth, bounds.minWidth, bounds.maxWidth, fallback)
      : fallback;
  }
  try {
    const raw = store.getItem(sidebarWidthStorageKey(id));
    const resolved = parseStoredSidebarWidth(raw, bounds);
    if (storage === undefined) entry.memoryWidth = resolved;
    return resolved;
  } catch {
    return entry.memoryWidth !== null
      ? clampSidebarWidth(entry.memoryWidth, bounds.minWidth, bounds.maxWidth, fallback)
      : fallback;
  }
}

export function writeStoredSidebarWidth(
  id: string,
  nextWidth: number,
  bounds: SidebarWidthBounds,
  storage?: SidebarStorageLike | null,
): number {
  const defaultClamped = clampSidebarWidth(bounds.defaultWidth, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
  const clamped = clampSidebarWidth(nextWidth, bounds.minWidth, bounds.maxWidth, defaultClamped);
  const entry = getEntry(id);
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (storage === undefined) entry.memoryWidth = clamped;
  if (store) {
    const key = sidebarWidthStorageKey(id);
    try {
      if (clamped === defaultClamped) store.removeItem(key);
      else store.setItem(key, String(clamped));
      if (storage === undefined) entry.storageWriteFailed = false;
    } catch {
      if (storage === undefined) entry.storageWriteFailed = true;
    }
  }
  if (storage === undefined) notifyEntry(id);
  return clamped;
}

export function resetStoredSidebarWidth(id?: string, storage?: SidebarStorageLike | null): void {
  const store = storage !== undefined ? storage : localStorageOrNull();
  if (id !== undefined) {
    const key = sidebarWidthStorageKey(id);
    if (store) {
      try {
        store.removeItem(key);
      } catch {
        // Ignore blocked storage during reset/logout cleanup.
      }
    }
    if (storage === undefined) {
      const entry = entries.get(id);
      if (entry) {
        const hadValue = entry.memoryWidth !== null;
        entry.memoryWidth = null;
        entry.storageWriteFailed = false;
        if (hadValue) notifyEntry(id);
      }
    }
    return;
  }

  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    const keysToRemove: string[] = [];
    try {
      for (let i = 0; i < store.length; i += 1) {
        const key = store.key(i);
        if (key && key.startsWith(SIDEBAR_WIDTH_STORAGE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) store.removeItem(key);
    } catch {
      // Ignore blocked storage during teardown.
    }
  }
  if (storage === undefined) {
    for (const [entryId, entry] of entries) {
      const hadValue = entry.memoryWidth !== null;
      entry.memoryWidth = null;
      entry.storageWriteFailed = false;
      if (hadValue) notifyEntry(entryId);
    }
  }
}

export function nextSidebarWidthForKey(
  key: string,
  shiftKey: boolean,
  currentWidth: number,
  bounds: SidebarWidthBounds,
  side: SidebarResizeSide = 'left',
): number | null {
  const step = shiftKey ? SIDEBAR_RESIZE_LARGE_STEP_PX : SIDEBAR_RESIZE_STEP_PX;
  const dir = side === 'left' ? 1 : -1;
  switch (key) {
    case 'ArrowRight':
      return clampSidebarWidth(currentWidth + step * dir, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
    case 'ArrowLeft':
      return clampSidebarWidth(currentWidth - step * dir, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
    case 'Home':
      return clampSidebarWidth(bounds.minWidth, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
    case 'End':
      return clampSidebarWidth(bounds.maxWidth, bounds.minWidth, bounds.maxWidth, bounds.defaultWidth);
    default:
      return null;
  }
}

function attachStorageSync(): void {
  if (stopStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== localStorageOrNull()) return;
    if (event.key === null) {
      for (const [id, entry] of entries) {
        entry.storageWriteFailed = false;
        entry.memoryWidth = null;
        notifyEntry(id);
      }
      return;
    }
    if (!event.key.startsWith(SIDEBAR_WIDTH_STORAGE_PREFIX)) return;
    const id = event.key.slice(SIDEBAR_WIDTH_STORAGE_PREFIX.length);
    const entry = entries.get(id);
    if (!entry) return;
    entry.storageWriteFailed = false;
    entry.memoryWidth = null;
    notifyEntry(id);
  };
  window.addEventListener('storage', onStorage);
  stopStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopStorageListener = null;
  };
}

function totalListenerCount(): number {
  let count = 0;
  for (const entry of entries.values()) count += entry.listeners.size;
  return count;
}

function subscribeSidebarWidth(id: string, listener: () => void): () => void {
  const entry = getEntry(id);
  entry.listeners.add(listener);
  attachStorageSync();
  return () => {
    entry.listeners.delete(listener);
    if (totalListenerCount() === 0) stopStorageListener?.();
  };
}

export interface UseResizableSidebarOptions {
  id: string;
  minWidth?: number | undefined;
  defaultWidth?: number | undefined;
  maxWidth?: number | undefined;
  /** Optional width reserved for the rest of the workspace so maxWidth adapts to narrow viewports. */
  reservedViewportWidth?: number | undefined;
  side?: SidebarResizeSide | undefined;
}

export interface ResizableSidebarController {
  id: string;
  width: number;
  minWidth: number;
  defaultWidth: number;
  maxWidth: number;
  side: SidebarResizeSide;
  isDragging: boolean;
  setWidth: (next: number) => void;
  resetWidth: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
  cssVarStyle: CSSProperties;
}

function readCurrentViewportWidth(): number {
  if (typeof window === 'undefined') return 1440;
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1440;
}

function subscribeViewportWidth(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined;
  }
  window.addEventListener('resize', listener);
  return () => window.removeEventListener('resize', listener);
}

export function useResizableSidebar(options: UseResizableSidebarOptions): ResizableSidebarController {
  const id = options.id;
  const minWidth = options.minWidth ?? DEFAULT_SIDEBAR_MIN_WIDTH;
  const hardMaxWidth = options.maxWidth ?? DEFAULT_SIDEBAR_MAX_WIDTH;
  const reservedViewportWidth = options.reservedViewportWidth;
  const viewportWidth = useSyncExternalStore(
    subscribeViewportWidth,
    readCurrentViewportWidth,
    () => 1440,
  );
  const maxWidth =
    reservedViewportWidth !== undefined
      ? computeMaxSidebarWidth(viewportWidth, reservedViewportWidth, minWidth, hardMaxWidth)
      : hardMaxWidth;
  const defaultWidth = clampSidebarWidth(
    options.defaultWidth ?? DEFAULT_SIDEBAR_DEFAULT_WIDTH,
    minWidth,
    maxWidth,
    DEFAULT_SIDEBAR_DEFAULT_WIDTH,
  );
  const side: SidebarResizeSide = options.side ?? 'left';
  const bounds: SidebarWidthBounds = { minWidth, maxWidth, defaultWidth };
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const cleanupRef = useRef<(() => void) | null>(null);

  const subscribe = useCallback((listener: () => void) => subscribeSidebarWidth(id, listener), [id]);
  const getSnapshot = useCallback(
    () => readStoredSidebarWidth(id, boundsRef.current),
    [id],
  );
  const getServerSnapshot = useCallback(() => defaultWidth, [defaultWidth]);

  const width = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const clampedWidth = clampSidebarWidth(width, minWidth, maxWidth, defaultWidth);

  const subscribeDrag = useCallback((listener: () => void) => subscribeDragging(id, listener), [id]);
  const getDragSnapshot = useCallback(() => readDragging(id), [id]);
  const isDragging = useSyncExternalStore(subscribeDrag, getDragSnapshot, () => false);

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    },
    [],
  );

  const setWidth = useCallback(
    (next: number) => {
      writeStoredSidebarWidth(id, next, boundsRef.current);
    },
    [id],
  );

  const resetWidth = useCallback(() => {
    writeStoredSidebarWidth(id, boundsRef.current.defaultWidth, boundsRef.current);
  }, [id]);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0 || event.isPrimary === false) return;
      event.preventDefault();
      cleanupRef.current?.();

      const target = event.currentTarget;
      const pointerId = event.pointerId;
      const startX = event.clientX;
      const startWidth = clampSidebarWidth(
        readStoredSidebarWidth(id, boundsRef.current),
        boundsRef.current.minWidth,
        boundsRef.current.maxWidth,
        boundsRef.current.defaultWidth,
      );
      let latestWidth = startWidth;
      const dir = side === 'left' ? 1 : -1;

      if (typeof target.setPointerCapture === 'function') {
        try {
          target.setPointerCapture(pointerId);
        } catch {
          // Synthetic or detached pointers may reject capture; window listeners still work.
        }
      }

      const prevCursor = typeof document !== 'undefined' && document.body?.style ? document.body.style.cursor : null;
      const prevUserSelect = typeof document !== 'undefined' && document.body?.style ? document.body.style.userSelect : null;

      if (typeof document !== 'undefined' && document.body?.style) {
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }
      setDragging(id, true);

      const entry = getEntry(id);
      const prevMemoryWidth = entry.memoryWidth;
      const prevStorageWriteFailed = entry.storageWriteFailed;
      let didMove = false;
      const setMemoryWidth = (next: number) => {
        const clamped = clampSidebarWidth(
          next,
          boundsRef.current.minWidth,
          boundsRef.current.maxWidth,
          boundsRef.current.defaultWidth,
        );
        if (clamped === latestWidth) return;
        didMove = true;
        latestWidth = clamped;
        entry.memoryWidth = clamped;
        entry.storageWriteFailed = true;
        notifyEntry(id);
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        window.removeEventListener('blur', onWindowBlur);
        window.removeEventListener('keydown', onEscapeKey, true);
        if (typeof target.releasePointerCapture === 'function') {
          try {
            if (!target.hasPointerCapture || target.hasPointerCapture(pointerId)) {
              target.releasePointerCapture(pointerId);
            }
          } catch {
            // Ignore release errors if pointer was already released.
          }
        }
        if (prevCursor !== null && typeof document !== 'undefined' && document.body?.style) {
          document.body.style.cursor = prevCursor;
        }
        if (prevUserSelect !== null && typeof document !== 'undefined' && document.body?.style) {
          document.body.style.userSelect = prevUserSelect;
        }
        setDragging(id, false);
        if (cleanupRef.current === cleanup) cleanupRef.current = null;
      };

      const commitClientXInMemory = (clientX: number) => {
        const delta = (clientX - startX) * dir;
        setMemoryWidth(startWidth + delta);
      };

      const restorePreDragState = () => {
        const changed = didMove && latestWidth !== startWidth;
        entry.memoryWidth = prevMemoryWidth;
        entry.storageWriteFailed = prevStorageWriteFailed;
        cleanup();
        if (changed) notifyEntry(id);
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        commitClientXInMemory(moveEvent.clientX);
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        const delta = (upEvent.clientX - startX) * dir;
        const nextWidth = clampSidebarWidth(
          startWidth + delta,
          boundsRef.current.minWidth,
          boundsRef.current.maxWidth,
          boundsRef.current.defaultWidth,
        );
        if (didMove || nextWidth !== startWidth) {
          writeStoredSidebarWidth(id, nextWidth, boundsRef.current);
          cleanup();
        } else {
          restorePreDragState();
        }
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        restorePreDragState();
      };

      const onWindowBlur = () => {
        restorePreDragState();
      };

      const onEscapeKey = (keyEvent: globalThis.KeyboardEvent) => {
        if (keyEvent.key !== 'Escape') return;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        restorePreDragState();
      };

      cleanupRef.current = cleanup;
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
      window.addEventListener('blur', onWindowBlur);
      window.addEventListener('keydown', onEscapeKey, true);
    },
    [id, side],
  );

  const onDoubleClick = useCallback(() => {
    resetWidth();
  }, [resetWidth]);

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
      const current = readStoredSidebarWidth(id, boundsRef.current);
      const next = nextSidebarWidthForKey(event.key, event.shiftKey, current, boundsRef.current, side);
      if (next === null) return;
      event.preventDefault();
      writeStoredSidebarWidth(id, next, boundsRef.current);
    },
    [id, side],
  );

  const cssVarStyle = { '--ludy-sidebar-w': `${clampedWidth}px` } as CSSProperties;

  return {
    id,
    width: clampedWidth,
    minWidth,
    defaultWidth,
    maxWidth,
    side,
    isDragging,
    setWidth,
    resetWidth,
    onPointerDown,
    onDoubleClick,
    onKeyDown,
    cssVarStyle,
  };
}
