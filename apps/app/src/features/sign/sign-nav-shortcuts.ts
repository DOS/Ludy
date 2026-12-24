// SPDX-License-Identifier: AGPL-3.0-only
// Pure keyboard navigation shortcut matcher for Ludy eSign (Wave 41E, Slice 126, #12294).
// Supports single-key shortcuts (N, /, ?) and G-prefix chords (G E, G T, G R) while strictly
// ignoring editable targets and modifier combos (Ctrl/Meta/Alt) so Prepare Studio Ctrl/Cmd+D
// and browser shortcuts never collide.

export const SIGN_NAV_CHORD_TIMEOUT_MS = 1000;

export type SignNavShortcutAction =
  | 'new_envelope'
  | 'focus_search'
  | 'go_envelopes'
  | 'go_templates'
  | 'go_renewals'
  | 'toggle_cheatsheet';

export interface SignNavKeyboardEventLike {
  key: string;
  ctrlKey?: boolean | undefined;
  metaKey?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  repeat?: boolean | undefined;
  isComposing?: boolean | undefined;
  defaultPrevented?: boolean | undefined;
  target?: EventTarget | null | undefined;
}

export interface SignNavChordState {
  pendingPrefix: 'g' | null;
  prefixAtMs: number;
}

export const INITIAL_SIGN_NAV_CHORD_STATE: SignNavChordState = {
  pendingPrefix: null,
  prefixAtMs: 0,
};

export interface ResolveSignNavShortcutOptions {
  nowMs?: number | undefined;
  chordTimeoutMs?: number | undefined;
  modalOpen?: boolean | undefined;
  shortcutsDialogOpen?: boolean | undefined;
}

export interface ResolveSignNavShortcutResult {
  action: SignNavShortcutAction | null;
  nextChord: SignNavChordState;
  consumed: boolean;
}

interface ElementLike {
  tagName?: unknown;
  isContentEditable?: unknown;
  contentEditable?: unknown;
  open?: unknown;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  parentElement?: ElementLike | null;
  parentNode?: ElementLike | null;
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const EDITABLE_ROLES = new Set(['textbox', 'combobox', 'searchbox']);
const MAX_ANCESTOR_DEPTH = 32;

function asElementLike(target: unknown): ElementLike | null {
  if (!target || typeof target !== 'object') return null;
  return target as ElementLike;
}

function readAttr(el: ElementLike, name: string): string | null {
  if (typeof el.getAttribute !== 'function') return null;
  return el.getAttribute(name);
}

/**
 * Returns true when the keyboard event target is an editable form control or inside a
 * contenteditable region, so navigation shortcuts never hijack user typing.
 */
export function isEditableKeyboardTarget(target: EventTarget | null | undefined): boolean {
  let node = asElementLike(target);
  let contentEditableBlocked = false;
  let depth = 0;

  while (node && depth < MAX_ANCESTOR_DEPTH) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
    if (EDITABLE_TAGS.has(tag)) return true;

    const role = readAttr(node, 'role')?.trim().toLowerCase() ?? '';
    if (EDITABLE_ROLES.has(role)) return true;

    if (!contentEditableBlocked) {
      if (node.isContentEditable === true) return true;
      const ceAttr = readAttr(node, 'contenteditable');
      const ceProp =
        typeof node.contentEditable === 'string' && node.contentEditable.trim() !== ''
          ? node.contentEditable
          : null;
      const ce = ceAttr !== null ? ceAttr : ceProp;
      if (ce !== null) {
        const normalized = ce.trim().toLowerCase();
        if (
          (ceAttr !== null && normalized === '') ||
          normalized === 'true' ||
          normalized === 'plaintext-only'
        ) {
          return true;
        }
        if (normalized === 'false') {
          contentEditableBlocked = true;
        }
      }
    }

    node = asElementLike(node.parentElement ?? node.parentNode);
    depth += 1;
  }

  return false;
}

const BLOCKING_OVERLAY_ROLES = new Set(['dialog', 'alertdialog', 'menu']);
const BLOCKING_OVERLAY_SLOTS = new Set([
  'dialog-content',
  'sheet-content',
  'popover-content',
  'select-content',
  'menu-content',
  'dropdown-menu-content',
]);
const BLOCKING_OVERLAY_SELECTOR = [
  'dialog[open]',
  '[role="dialog"]:not([data-closed])',
  '[role="alertdialog"]:not([data-closed])',
  '[aria-modal="true"]:not([data-closed])',
  '[role="menu"]:not([data-closed])',
  '[data-slot="dialog-content"]:not([data-closed])',
  '[data-slot="sheet-content"]:not([data-closed])',
  '[data-slot="popover-content"]:not([data-closed])',
  '[data-slot="select-content"]:not([data-closed])',
  '[data-slot="menu-content"]:not([data-closed])',
  '[data-slot="dropdown-menu-content"]:not([data-closed])',
].join(', ');

function isInsideBlockingOverlayTarget(target: EventTarget | null | undefined): boolean {
  const el = asElementLike(target);
  if (!el) return false;
  if (typeof el.closest === 'function') {
    try {
      if (el.closest(BLOCKING_OVERLAY_SELECTOR)) {
        return true;
      }
    } catch {
      // Ignore selector errors on minimal test doubles and fall back to ancestor walk.
    }
  }
  let node: ElementLike | null = el;
  let depth = 0;
  while (node && depth < MAX_ANCESTOR_DEPTH) {
    const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
    const role = readAttr(node, 'role')?.trim().toLowerCase() ?? '';
    const ariaModal = readAttr(node, 'aria-modal')?.trim().toLowerCase() ?? '';
    const dataSlot = readAttr(node, 'data-slot')?.trim().toLowerCase() ?? '';
    const isClosed = readAttr(node, 'data-closed') !== null;
    if (
      !isClosed &&
      (BLOCKING_OVERLAY_ROLES.has(role) ||
        ariaModal === 'true' ||
        BLOCKING_OVERLAY_SLOTS.has(dataSlot) ||
        (tag === 'DIALOG' && (node.open === true || readAttr(node, 'open') !== null)))
    ) {
      return true;
    }
    node = asElementLike(node.parentElement ?? node.parentNode);
    depth += 1;
  }
  return false;
}

/**
 * Pure keyboard event resolver for eSign power-user navigation shortcuts.
 *
 * Supported bindings:
 * - `?`: toggle shortcut cheat-sheet dialog
 * - `/`: focus eSign contract search input
 * - `N`: start a new envelope
 * - `G` then `E`: jump to Envelopes list
 * - `G` then `T`: jump to Templates library
 * - `G` then `R`: jump to Renewals radar
 */
export function resolveSignNavShortcut(
  event: SignNavKeyboardEventLike,
  chordState: SignNavChordState = INITIAL_SIGN_NAV_CHORD_STATE,
  options?: ResolveSignNavShortcutOptions,
): ResolveSignNavShortcutResult {
  if (event.defaultPrevented || event.repeat || event.isComposing) {
    return { action: null, nextChord: chordState, consumed: false };
  }

  if (event.ctrlKey || event.metaKey || event.altKey) {
    return { action: null, nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: false };
  }

  if (isEditableKeyboardTarget(event.target)) {
    return { action: null, nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: false };
  }

  const shortcutsDialogOpen = Boolean(options?.shortcutsDialogOpen);
  const modalOpen = Boolean(options?.modalOpen);

  if (shortcutsDialogOpen) {
    if (event.key === '?') {
      return {
        action: 'toggle_cheatsheet',
        nextChord: INITIAL_SIGN_NAV_CHORD_STATE,
        consumed: true,
      };
    }
    return { action: null, nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: false };
  }

  if (modalOpen || isInsideBlockingOverlayTarget(event.target)) {
    return { action: null, nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: false };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const timeoutMs = options?.chordTimeoutMs ?? SIGN_NAV_CHORD_TIMEOUT_MS;
  const hasActiveG =
    chordState.pendingPrefix === 'g' &&
    nowMs >= chordState.prefixAtMs &&
    nowMs - chordState.prefixAtMs <= timeoutMs;

  const lower = event.key.toLowerCase();

  if (hasActiveG && !event.shiftKey) {
    if (lower === 'e') {
      return { action: 'go_envelopes', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
    }
    if (lower === 't') {
      return { action: 'go_templates', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
    }
    if (lower === 'r') {
      return { action: 'go_renewals', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
    }
  }

  if (event.key === '?') {
    return { action: 'toggle_cheatsheet', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
  }

  if (event.key === '/') {
    return { action: 'focus_search', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
  }

  if (!event.shiftKey && lower === 'n') {
    return { action: 'new_envelope', nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: true };
  }

  if (!event.shiftKey && lower === 'g') {
    return {
      action: null,
      nextChord: { pendingPrefix: 'g', prefixAtMs: nowMs },
      consumed: false,
    };
  }

  return { action: null, nextChord: INITIAL_SIGN_NAV_CHORD_STATE, consumed: false };
}
