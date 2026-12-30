// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard-first navigation and action shortcuts for Project Board and List views (Wave 16B Slice 3, #7977).
import { useEffect } from 'react';

export type ProjectBoardShortcutAction =
  | 'new_task'
  | 'focus_search'
  | 'next_task'
  | 'prev_task'
  | 'edit_task'
  | 'assign_task'
  | 'set_priority'
  | 'set_status'
  | 'toggle_select'
  | 'toggle_filter'
  | 'toggle_display'
  | 'view_board'
  | 'view_list'
  | 'view_table'
  | 'move_col_prev'
  | 'move_col_next'
  | 'open_vy'
  | 'toggle_shortcuts';

export interface ShortcutTargetLike {
  tagName?: string | undefined;
  isContentEditable?: boolean | undefined;
  getAttribute?: ((name: string) => string | null) | undefined;
  closest?: ((selector: string) => unknown) | undefined;
}

export interface ShortcutEventLike {
  key: string;
  metaKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  nativeEvent?:
    | {
        isComposing?: boolean | undefined;
        keyCode?: number | undefined;
      }
    | undefined;
  target: EventTarget | ShortcutTargetLike | null;
}

/**
 * Returns true when a keyboard event is part of an active IME composition
 * session (e.g. Vietnamese Telex/VNI, Japanese, Chinese), including Safari/WebKit
 * keyCode 229 and Process/Dead keys.
 */
export function isImeComposingEvent(
  event: Pick<ShortcutEventLike, 'key' | 'isComposing' | 'keyCode' | 'nativeEvent'>,
): boolean {
  return (
    event.isComposing === true ||
    event.nativeEvent?.isComposing === true ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.key === 'Process' ||
    event.key === 'Dead'
  );
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const INTERACTIVE_ENTER_TAGS = new Set(['BUTTON', 'A', 'SUMMARY']);
const OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"], [data-slot="dialog-content"], [data-testid="task-inline-title-form"]';

function asTargetLike(target: EventTarget | ShortcutTargetLike | null): ShortcutTargetLike | null {
  if (!target || typeof target !== 'object') return null;
  return target as ShortcutTargetLike;
}

function isTextInputTarget(target: ShortcutTargetLike | null): boolean {
  if (!target) return false;
  const tag = target.tagName?.toUpperCase();
  if (tag && EDITABLE_TAGS.has(tag)) return true;
  if (target.isContentEditable === true) return true;
  const ce = target.getAttribute?.('contenteditable');
  if (ce !== undefined && ce !== null && ce.toLowerCase() !== 'false') return true;
  if (target.closest?.('[contenteditable=""], [contenteditable="true"]')) return true;
  return false;
}

/**
 * Returns true when a keyboard shortcut should be ignored because the event target
 * is an editable control or inside an open dialog, popover, or menu.
 */
export function isEditableShortcutTarget(target: EventTarget | ShortcutTargetLike | null): boolean {
  const el = asTargetLike(target);
  if (!el) return false;
  if (isTextInputTarget(el)) return true;
  if (el.closest?.(OVERLAY_SELECTOR)) return true;
  return false;
}

function isInteractiveEnterTarget(target: ShortcutTargetLike | null): boolean {
  if (!target) return false;
  const tag = target.tagName?.toUpperCase();
  if (tag && INTERACTIVE_ENTER_TAGS.has(tag)) return true;
  if (target.closest?.('button, a[href], [role="button"], [role="checkbox"], [role="menuitem"], [role="tab"]')) {
    return true;
  }
  return false;
}

export function resolveProjectBoardShortcutAction(
  event: ShortcutEventLike,
  opts?: {
    shortcutsDialogOpen?: boolean | undefined;
    hasOpenOverlay?: boolean | undefined;
  },
): ProjectBoardShortcutAction | null {
  if (isImeComposingEvent(event)) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;

  const target = asTargetLike(event.target);

  // Allow `?` to toggle the shortcuts legend closed even while the legend dialog has focus,
  // unless focus is inside a text input.
  if (event.key === '?') {
    if (isTextInputTarget(target)) return null;
    if (opts?.shortcutsDialogOpen) return 'toggle_shortcuts';
    if (isEditableShortcutTarget(target) || opts?.hasOpenOverlay) return null;
    return 'toggle_shortcuts';
  }

  if (event.shiftKey) return null;
  if (isEditableShortcutTarget(target) || opts?.hasOpenOverlay) return null;

  switch (event.key) {
    case 'c':
      return 'new_task';
    case '/':
      return 'focus_search';
    case 'j':
      return 'next_task';
    case 'k':
      return 'prev_task';
    case 'Enter':
      if (isInteractiveEnterTarget(target)) return null;
      return 'edit_task';
    case 'e':
      return 'edit_task';
    case 'a':
      return 'assign_task';
    case 'p':
      return 'set_priority';
    case 's':
      return 'set_status';
    case 'x':
      return 'toggle_select';
    case 'f':
      return 'toggle_filter';
    case 'd':
      return 'toggle_display';
    case 'b':
      return 'view_board';
    case 'l':
      return 'view_list';
    case 't':
      return 'view_table';
    case '[':
      return 'move_col_prev';
    case ']':
      return 'move_col_next';
    case 'v':
      return 'open_vy';
    default:
      return null;
  }
}

export function stepActiveTaskIndex(
  orderedIds: readonly string[],
  currentId: string | null,
  direction: 'next' | 'prev',
): string | null {
  if (orderedIds.length === 0) return null;
  if (currentId === null) {
    return direction === 'next' ? (orderedIds[0] ?? null) : (orderedIds[orderedIds.length - 1] ?? null);
  }
  const idx = orderedIds.indexOf(currentId);
  if (idx === -1) {
    return direction === 'next' ? (orderedIds[0] ?? null) : (orderedIds[orderedIds.length - 1] ?? null);
  }
  const nextIdx = direction === 'next' ? Math.min(idx + 1, orderedIds.length - 1) : Math.max(idx - 1, 0);
  return orderedIds[nextIdx] ?? null;
}

export interface UseProjectBoardShortcutsOptions {
  enabled: boolean;
  shortcutsDialogOpen: boolean;
  /** Returns true if the shortcut was consumed (suppressing default browser / layout handlers). */
  onAction: (action: ProjectBoardShortcutAction) => boolean;
}

export function useProjectBoardShortcuts({
  enabled,
  shortcutsDialogOpen,
  onAction,
}: UseProjectBoardShortcutsOptions): void {
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) return;
      const hasOpenOverlay =
        typeof document !== 'undefined' &&
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [data-slot="dialog-content"], [data-slot="popover-content"]',
        ) !== null;
      const action = resolveProjectBoardShortcutAction(event, {
        shortcutsDialogOpen,
        hasOpenOverlay,
      });
      if (!action) return;
      if (onAction(action)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [enabled, shortcutsDialogOpen, onAction]);
}
