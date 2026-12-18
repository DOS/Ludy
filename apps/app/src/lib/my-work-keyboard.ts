// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard-first shortcut matcher for /$slug/my-work (Wave 16C Slice 3, #8048, #8045).
// Strictly guarded against active inputs, textareas, selects, contenteditable elements,
// open dialogs, modifier keys, and repeated keydown events.

export type MyWorkKeyboardAction =
  | 'next'
  | 'previous'
  | 'open'
  | 'toggleComplete'
  | 'priority1'
  | 'priority2'
  | 'priority3'
  | 'priority4'
  | 'quickAdd'
  | 'search'
  | 'toggleDisplay'
  | 'toggleLayout'
  | 'toggleSplitCalendar'
  | 'toggleShortcuts';

export interface MyWorkKeyboardEventLike {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  target: EventTarget | null;
}

export interface MyWorkKeyboardMatchOptions {
  /** When true, allows `?` to close the shortcuts dialog even though focus is inside `[role="dialog"]`. */
  shortcutsDialogOpen?: boolean | undefined;
}

interface TargetElementLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  closest?: (selector: string) => unknown;
}

const SINGLE_KEYS: Readonly<Record<string, MyWorkKeyboardAction>> = {
  j: 'next',
  k: 'previous',
  e: 'open',
  x: 'toggleComplete',
  '1': 'priority1',
  '2': 'priority2',
  '3': 'priority3',
  '4': 'priority4',
  c: 'quickAdd',
  n: 'quickAdd',
  '/': 'search',
  d: 'toggleDisplay',
  v: 'toggleLayout',
  s: 'toggleSplitCalendar',
};

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as TargetElementLike | null;
  if (!el || typeof el.tagName !== 'string') return false;
  if (el.isContentEditable === true) return true;
  const tag = el.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return typeof el.closest === 'function' && el.closest('[contenteditable="true"]') !== null;
}

function isInsideDialog(target: EventTarget | null): boolean {
  const el = target as TargetElementLike | null;
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest('[role="dialog"]') !== null;
}

function isInteractiveControl(target: EventTarget | null): boolean {
  const el = target as TargetElementLike | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toUpperCase();
  return tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY';
}

/**
 * Matches a keyboard event on `/$slug/my-work` to a semantic action, or returns `null`.
 * Respects shell shortcuts (`[`, `Alt+Q`) and never intercepts typing inside form fields or dialogs.
 */
export function matchMyWorkKeyboardShortcut(
  event: MyWorkKeyboardEventLike,
  options: MyWorkKeyboardMatchOptions = {},
): MyWorkKeyboardAction | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return null;
  if (isEditableTarget(event.target)) return null;

  if (event.key === '?') {
    if (isInsideDialog(event.target) && !options.shortcutsDialogOpen) return null;
    return 'toggleShortcuts';
  }

  if (event.shiftKey) return null;
  if (isInsideDialog(event.target)) return null;

  if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
    if (isInteractiveControl(event.target)) return null;
    return 'open';
  }

  return SINGLE_KEYS[event.key.toLowerCase()] ?? null;
}
