// SPDX-License-Identifier: AGPL-3.0-only
// Pure keyboard shortcut guards for global shell controls (#13835):
// Cmd/Ctrl+J toggles the global Vy drawer and `?` opens the global shortcuts modal
// without hijacking editable fields, IME composition, or route-level `?` handlers.
import { isEditableTarget } from './quick-add.ts';

export interface ShellShortcutKeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey?: boolean | undefined;
  repeat?: boolean | undefined;
  defaultPrevented?: boolean | undefined;
  isComposing?: boolean | undefined;
  target?: EventTarget | null | undefined;
}

export function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
}

/**
 * True when pressing Cmd/Ctrl+J should toggle the global Vy drawer:
 * - ignored on `/$slug/vy` where Vy already owns the full page;
 * - ignored when another blocking modal dialog is open;
 * - respects `defaultPrevented` and IME composition.
 */
export function isVyDrawerToggleShortcut(
  event: ShellShortcutKeyLike,
  opts: {
    isVyWorkspace: boolean;
    modalOpen?: boolean | undefined;
  },
): boolean {
  if (opts.isVyWorkspace || opts.modalOpen) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.repeat) return false;
  if (event.defaultPrevented || event.isComposing) return false;
  return event.key.toLowerCase() === 'j';
}

/**
 * True when pressing `?` should toggle the global shortcuts cheat-sheet modal:
 * - allows `shiftKey` because `?` is Shift+/ on US keyboards;
 * - rejects Ctrl/Meta/Alt modifiers, key repeat, IME composition, and `defaultPrevented`;
 * - never intercepts typing inside `<input>`, `<textarea>`, `<select>`, or `[contenteditable]`;
 * - when the global shortcuts modal is already open, pressing `?` closes it.
 */
export function isGlobalShortcutsModalShortcut(
  event: ShellShortcutKeyLike,
  opts: {
    shortcutsOpen?: boolean | undefined;
    modalOpen?: boolean | undefined;
    activeElement?: unknown;
  },
): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return false;
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.key !== '?') return false;
  if (isEditableTarget(opts.activeElement) || isEditableTarget(event.target)) return false;
  if (opts.shortcutsOpen) return true;
  if (opts.modalOpen) return false;
  return true;
}
