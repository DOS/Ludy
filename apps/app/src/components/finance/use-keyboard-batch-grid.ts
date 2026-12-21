// SPDX-License-Identifier: AGPL-3.0-only
// Reusable keyboard-first batch review grid hook for Accounting screens (Wave 7B-1B, issue #10903).
// Supports J/ArrowDown, K/ArrowUp, Space (preview without scrolling), E (edit active row),
// A (batch approve), ? (shortcut legend), and Escape (close legend / clear active row).
// Strictly suppresses keystrokes inside form fields, contenteditable elements, open dialogs,
// IME composition, or when Ctrl/Cmd/Alt modifiers are held.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { scrollBehavior } from '../../lib/media.ts';
import { hasOpenModalDialog, isEditableTarget, OPEN_MODAL_DIALOG_SELECTOR } from '../../lib/quick-add.ts';

export type BatchGridShortcutAction =
  | 'next'
  | 'prev'
  | 'preview'
  | 'edit'
  | 'approve'
  | 'toggle_legend'
  | 'escape';

export interface BatchGridKeyboardEventLike {
  key: string;
  code?: string | undefined;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  defaultPrevented?: boolean | undefined;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  target: EventTarget | null;
}

export interface MatchBatchGridShortcutOptions {
  /** True while the shortcut legend dialog itself is open (allows `?` and `Escape` to close it). */
  legendOpen?: boolean | undefined;
  /** Document reference used to detect any open `[role="dialog"]` or `<dialog open>`. */
  doc?: { activeElement?: unknown; querySelector?: ((selector: string) => unknown) | undefined } | null | undefined;
}

interface NodeLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  hasAttribute?: (name: string) => boolean;
}

const INTERACTIVE_SPACE_SELECTOR =
  'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"]';

function isContentEditableOrFormField(el: unknown): boolean {
  if (isEditableTarget(el)) return true;
  const node = el as NodeLike | null;
  if (!node) return false;
  if (typeof node.closest === 'function') {
    if (node.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null) {
      return true;
    }
  }
  return false;
}

function isElementInsideDialog(el: unknown): boolean {
  const node = el as NodeLike | null;
  if (!node || typeof node.closest !== 'function') return false;
  return node.closest(OPEN_MODAL_DIALOG_SELECTOR) !== null;
}

function isNativeSpaceControl(el: unknown): boolean {
  const node = el as NodeLike | null;
  if (!node) return false;
  if (typeof node.tagName === 'string') {
    const tag = node.tagName.toUpperCase();
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  }
  if (typeof node.getAttribute === 'function') {
    const role = node.getAttribute('role');
    if (
      role === 'button' ||
      role === 'checkbox' ||
      role === 'switch' ||
      role === 'tab' ||
      role === 'menuitem'
    ) {
      return true;
    }
  }
  if (typeof node.closest === 'function') {
    return node.closest(INTERACTIVE_SPACE_SELECTOR) !== null;
  }
  return false;
}

/**
 * Pure shortcut matcher for Accounting batch review grids.
 * Returns the semantic action or `null` when suppressed by modifiers, form inputs, IME, or open dialogs.
 */
export function matchBatchGridShortcut(
  event: BatchGridKeyboardEventLike,
  options: MatchBatchGridShortcutOptions = {},
): BatchGridShortcutAction | null {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return null;
  if (event.ctrlKey || event.metaKey || event.altKey) return null;

  const activeEl = options.doc?.activeElement ?? null;
  if (isContentEditableOrFormField(event.target) || isContentEditableOrFormField(activeEl)) {
    return null;
  }

  const dialogOpen =
    isElementInsideDialog(event.target) ||
    isElementInsideDialog(activeEl) ||
    hasOpenModalDialog(options.doc);

  if (event.key === '?') {
    if (event.repeat) return null;
    if (dialogOpen && !options.legendOpen) return null;
    return 'toggle_legend';
  }

  if (event.key === 'Escape') {
    if (event.repeat) return null;
    if (dialogOpen && !options.legendOpen) return null;
    return 'escape';
  }

  if (dialogOpen) return null;
  if (event.shiftKey) return null;

  const lower = event.key.toLowerCase();
  if (lower === 'j' || event.key === 'ArrowDown') return 'next';
  if (lower === 'k' || event.key === 'ArrowUp') return 'prev';

  if (event.repeat) return null;

  if (event.key === ' ' || event.code === 'Space') {
    if (isNativeSpaceControl(event.target) || isNativeSpaceControl(activeEl)) return null;
    return 'preview';
  }

  if (lower === 'e') return 'edit';
  if (lower === 'a') return 'approve';

  return null;
}

export const BATCH_GRID_ACTIVE_ROW_CLASS =
  'bg-primary/5 ring-2 ring-inset ring-ring focus-visible:outline-none';

export interface UseKeyboardBatchGridOptions {
  /** Ordered IDs of visible rows in the batch review table. */
  rowIds: readonly string[];
  /** Disable all keyboard handling when false (defaults to true). */
  enabled?: boolean | undefined;
  /** Called on `Space` with the active row ID (e.g. open XML/detail preview). */
  onPreview?: ((rowId: string) => void) | undefined;
  /** Called on `E` with the active row ID (e.g. edit account or reclassify). */
  onEdit?: ((rowId: string) => void) | undefined;
  /** Called on `A` to trigger batch approve of eligible items. */
  onApproveBatch?: (() => void) | undefined;
  /** Optional hook run on `Escape` before clearing the active row; return true if handled. */
  onEscape?: (() => boolean) | undefined;
}

export interface BatchGridRowProps {
  ref: (el: HTMLTableRowElement | null) => void;
  tabIndex: number;
  'data-batch-grid-row': string;
  'data-active-row'?: 'true' | undefined;
  'aria-current'?: 'true' | undefined;
  onClick: () => void;
  className?: string | undefined;
}

export interface UseKeyboardBatchGridResult {
  activeRowId: string | null;
  setActiveRowId: (rowId: string | null) => void;
  legendOpen: boolean;
  setLegendOpen: (open: boolean) => void;
  legendTriggerRef: RefObject<HTMLButtonElement | null>;
  registerRowRef: (rowId: string) => (el: HTMLTableRowElement | null) => void;
  getRowProps: (rowId: string) => BatchGridRowProps;
}

export function useKeyboardBatchGrid({
  rowIds,
  enabled = true,
  onPreview,
  onEdit,
  onApproveBatch,
  onEscape,
}: UseKeyboardBatchGridOptions): UseKeyboardBatchGridResult {
  const [rawActiveRowId, setRawActiveRowId] = useState<string | null>(null);
  const [legendOpen, setLegendOpen] = useState(false);
  const legendTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLTableRowElement>>(new Map());
  const rowRefCallbacks = useRef<Map<string, (el: HTMLTableRowElement | null) => void>>(new Map());

  const activeRowId = rawActiveRowId && rowIds.includes(rawActiveRowId) ? rawActiveRowId : null;

  const setActiveRowId = useCallback((rowId: string | null) => {
    setRawActiveRowId(rowId);
  }, []);

  // Prune stale cached ref callbacks when the visible row list changes.
  useEffect(() => {
    const valid = new Set(rowIds);
    for (const id of rowRefCallbacks.current.keys()) {
      if (!valid.has(id)) {
        rowRefCallbacks.current.delete(id);
        rowRefs.current.delete(id);
      }
    }
  }, [rowIds]);

  const scrollRowIntoView = useCallback((rowId: string) => {
    const el = rowRefs.current.get(rowId);
    if (!el) return;
    el.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
    // Move DOM focus to the active row so Space previews the row (never a previously focused header button)
    // and screen readers announce the newly active row.
    el.focus?.({ preventScroll: true });
  }, []);

  const registerRowRef = useCallback((rowId: string) => {
    let cb = rowRefCallbacks.current.get(rowId);
    if (!cb) {
      cb = (el: HTMLTableRowElement | null) => {
        if (el) rowRefs.current.set(rowId, el);
        else rowRefs.current.delete(rowId);
      };
      rowRefCallbacks.current.set(rowId, cb);
    }
    return cb;
  }, []);

  const latestRef = useRef({
    legendOpen,
    rowIds,
    activeRowId,
    onPreview,
    onEdit,
    onApproveBatch,
    onEscape,
  });
  latestRef.current = {
    legendOpen,
    rowIds,
    activeRowId,
    onPreview,
    onEdit,
    onApproveBatch,
    onEscape,
  };

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const state = latestRef.current;
      const action = matchBatchGridShortcut(event, {
        legendOpen: state.legendOpen,
        doc: typeof document !== 'undefined' ? document : null,
      });
      if (!action) return;

      switch (action) {
        case 'toggle_legend': {
          event.preventDefault();
          setLegendOpen((prev) => !prev);
          return;
        }
        case 'escape': {
          if (state.legendOpen) {
            event.preventDefault();
            setLegendOpen(false);
            return;
          }
          if (state.onEscape?.()) {
            event.preventDefault();
            return;
          }
          if (state.activeRowId !== null) {
            event.preventDefault();
            setRawActiveRowId(null);
          }
          return;
        }
        case 'next': {
          if (state.rowIds.length === 0) return;
          event.preventDefault();
          const idx = state.activeRowId ? state.rowIds.indexOf(state.activeRowId) : -1;
          const nextIdx = idx < 0 ? 0 : Math.min(state.rowIds.length - 1, idx + 1);
          const nextId = state.rowIds[nextIdx];
          if (nextId) {
            setRawActiveRowId(nextId);
            scrollRowIntoView(nextId);
          }
          return;
        }
        case 'prev': {
          if (state.rowIds.length === 0) return;
          event.preventDefault();
          const idx = state.activeRowId ? state.rowIds.indexOf(state.activeRowId) : -1;
          const prevIdx = idx < 0 ? 0 : Math.max(0, idx - 1);
          const prevId = state.rowIds[prevIdx];
          if (prevId) {
            setRawActiveRowId(prevId);
            scrollRowIntoView(prevId);
          }
          return;
        }
        case 'preview': {
          if (!state.activeRowId || !state.onPreview) return;
          event.preventDefault();
          state.onPreview(state.activeRowId);
          return;
        }
        case 'edit': {
          if (!state.activeRowId || !state.onEdit) return;
          event.preventDefault();
          state.onEdit(state.activeRowId);
          return;
        }
        case 'approve': {
          if (!state.onApproveBatch) return;
          event.preventDefault();
          state.onApproveBatch();
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [enabled, scrollRowIntoView]);

  const getRowProps = useCallback(
    (rowId: string): BatchGridRowProps => {
      const isActive = activeRowId === rowId;
      return {
        ref: registerRowRef(rowId),
        tabIndex: isActive ? 0 : -1,
        'data-batch-grid-row': rowId,
        ...(isActive
          ? {
              'data-active-row': 'true' as const,
              'aria-current': 'true' as const,
              className: BATCH_GRID_ACTIVE_ROW_CLASS,
            }
          : {}),
        onClick: () => setRawActiveRowId(rowId),
      };
    },
    [activeRowId, registerRowRef],
  );

  return {
    activeRowId,
    setActiveRowId,
    legendOpen,
    setLegendOpen,
    legendTriggerRef,
    registerRowRef,
    getRowProps,
  };
}
