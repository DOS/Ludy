// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight disclosure state and toggle controller for collapsible sections in the Ludy extension popup.

export interface PopupDisclosureDocumentLike {
  readonly activeElement?: Node | null;
}

export interface PopupDisclosureToggleTarget {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  hasAttribute?(name: string): boolean;
  focus?(): void;
  ownerDocument?: PopupDisclosureDocumentLike | null;
}

export interface PopupDisclosureBodyTarget {
  id?: string;
  inert?: boolean;
  setAttribute(name: string, value: string): void;
  getAttribute?(name: string): string | null;
  removeAttribute?(name: string): void;
  contains?(other: Node | null): boolean;
  getRootNode?(): unknown;
  ownerDocument?: PopupDisclosureDocumentLike | null;
}

export interface PopupDisclosureLabels {
  readonly collapseLabel: string;
  readonly expandLabel: string;
  readonly sectionLabel: string;
}

export interface PopupDisclosureConfig {
  readonly toggle: PopupDisclosureToggleTarget;
  readonly body: PopupDisclosureBodyTarget;
  readonly collapseLabel: string;
  readonly expandLabel: string;
  readonly sectionLabel: string;
  readonly initialOpen: boolean;
  readonly onToggle?: (nextOpen: boolean) => void;
}

export interface PopupDisclosureController {
  isOpen: () => boolean;
  setOpen: (next: boolean) => boolean;
  toggleOpen: () => boolean;
}

// Strips C0/C1 controls, BiDi overrides/isolates, zero-width/format chars, and invisible fillers.
const UNTRUSTED_INVISIBLE_OR_CONTROL_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)/u;

function isCollapsibleWhitespace(cp: number): boolean {
  return cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029;
}

function sanitizeLabel(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (isCollapsibleWhitespace(cp)) {
      out += ' ';
      continue;
    }
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    if (UNTRUSTED_INVISIBLE_OR_CONTROL_RE.test(ch)) continue;
    out += ch;
  }
  return out.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function isDocumentLike(value: unknown): value is PopupDisclosureDocumentLike {
  return typeof value === 'object' && value !== null && 'activeElement' in value;
}

function resolveActiveElement(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
): Node | null {
  try {
    if (typeof body.getRootNode === 'function') {
      const root = body.getRootNode();
      if (isDocumentLike(root)) {
        return root.activeElement ?? null;
      }
    }
  } catch {
    // Fall back to ownerDocument or document if getRootNode() or root.activeElement throws.
  }
  let doc: PopupDisclosureDocumentLike | null = null;
  try {
    doc = body.ownerDocument ?? null;
  } catch {
    // Fall back to toggle.ownerDocument or global document.
  }
  if (!doc) {
    try {
      doc = toggle.ownerDocument ?? null;
    } catch {
      // Fall back to global document.
    }
  }
  if (!doc) {
    try {
      doc = typeof document !== 'undefined' ? document : null;
    } catch {
      doc = null;
    }
  }
  try {
    return doc?.activeElement ?? null;
  } catch {
    return null;
  }
}

function rescueFocusIfInsideBody(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
): void {
  try {
    if (typeof body.contains !== 'function' || typeof toggle.focus !== 'function') {
      return;
    }
    const active = resolveActiveElement(toggle, body);
    if (active !== null && !Object.is(active, toggle) && body.contains(active)) {
      toggle.focus();
    }
  } catch {
    // Isolate focus rescue failures so toggle and body disclosure attributes stay synchronized.
  }
}

function resolveBodyId(body: PopupDisclosureBodyTarget): string {
  const candidates: unknown[] = [];
  try {
    candidates.push(body.id);
  } catch {
    // Fall back to getAttribute('id') if reading body.id throws.
  }
  try {
    if (typeof body.getAttribute === 'function') {
      candidates.push(body.getAttribute('id'));
    }
  } catch {
    // Ignore getAttribute('id') errors so disclosure state still updates.
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    const clean = sanitizeLabel(candidate);
    if (clean.length > 0 && !/\s/.test(candidate) && clean === candidate.normalize('NFC')) {
      return candidate;
    }
  }
  return '';
}

function wireAriaControls(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
): void {
  const bodyId = resolveBodyId(body);
  if (!bodyId) return;
  try {
    if (typeof toggle.getAttribute === 'function') {
      const existing = toggle.getAttribute('aria-controls');
      if (existing !== null && sanitizeLabel(existing) !== '') {
        return;
      }
    } else if (typeof toggle.hasAttribute === 'function' && toggle.hasAttribute('aria-controls')) {
      return;
    }
    toggle.setAttribute('aria-controls', bodyId);
  } catch {
    // Ignore aria-controls wiring errors so core disclosure state stays synchronized.
  }
}

/** Synchronizes aria-expanded, aria-controls, aria-hidden, data-open, inert, focus, and accessible labels for a grid disclosure. */
export function applyPopupDisclosureState(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
  open: boolean,
  labels: PopupDisclosureLabels,
): boolean {
  const isOpen = Boolean(open);
  const collapseLabel = sanitizeLabel(labels.collapseLabel);
  const expandLabel = sanitizeLabel(labels.expandLabel);
  const sectionLabel = sanitizeLabel(labels.sectionLabel);
  const actionLabel = isOpen ? collapseLabel : expandLabel;
  const ariaLabel =
    actionLabel && sectionLabel
      ? `${actionLabel}: ${sectionLabel}`
      : actionLabel || sectionLabel;

  wireAriaControls(toggle, body);

  toggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  toggle.textContent = actionLabel;
  toggle.setAttribute('aria-label', ariaLabel);

  if (!isOpen) {
    rescueFocusIfInsideBody(toggle, body);
  }

  body.setAttribute('data-open', isOpen ? 'true' : 'false');
  if (isOpen) {
    let removedAriaHidden = false;
    let hasRemoveAttr = false;
    try {
      hasRemoveAttr = typeof body.removeAttribute === 'function';
    } catch {
      hasRemoveAttr = false;
    }
    if (hasRemoveAttr) {
      try {
        body.removeAttribute?.('aria-hidden');
        removedAriaHidden = true;
      } catch {
        // Fall back to aria-hidden="false" if removeAttribute('aria-hidden') throws.
      }
      try {
        body.removeAttribute?.('inert');
      } catch {
        // Continue syncing inert property even if removeAttribute('inert') throws.
      }
    }
    if (!removedAriaHidden) {
      try {
        body.setAttribute('aria-hidden', 'false');
      } catch {
        // Continue syncing inert property even if setAttribute throws.
      }
    }
    try {
      if ('inert' in body) {
        body.inert = false;
      }
    } catch {
      // Ignore inert property assignment errors while keeping DOM attributes synchronized.
    }
  } else {
    try {
      body.setAttribute('aria-hidden', 'true');
    } catch {
      // Continue syncing inert attributes even if setAttribute('aria-hidden') throws.
    }
    try {
      body.setAttribute('inert', '');
    } catch {
      // Continue syncing inert property even if setAttribute('inert') throws.
    }
    try {
      if ('inert' in body) {
        body.inert = true;
      }
    } catch {
      // Ignore inert property assignment errors while keeping DOM attributes synchronized.
    }
  }
  return isOpen;
}

/** Creates a disclosure controller that updates toggle/body accessibility state atomically without re-rendering the popup. */
export function createPopupDisclosureController(
  config: PopupDisclosureConfig,
): PopupDisclosureController {
  const toggle = config.toggle;
  const body = config.body;
  const labels: PopupDisclosureLabels = {
    collapseLabel: sanitizeLabel(config.collapseLabel),
    expandLabel: sanitizeLabel(config.expandLabel),
    sectionLabel: sanitizeLabel(config.sectionLabel),
  };
  const onToggle = typeof config.onToggle === 'function' ? config.onToggle : undefined;

  let open = applyPopupDisclosureState(toggle, body, Boolean(config.initialOpen), labels);
  let notifying = false;

  const setOpen = (next: boolean): boolean => {
    const nextOpen = Boolean(next);
    if (notifying || nextOpen === open) {
      return open;
    }
    const previousOpen = open;
    notifying = true;
    try {
      open = applyPopupDisclosureState(toggle, body, nextOpen, labels);
      if (onToggle) {
        try {
          onToggle(open);
        } catch (error) {
          open = previousOpen;
          applyPopupDisclosureState(toggle, body, previousOpen, labels);
          throw error;
        }
      }
    } finally {
      notifying = false;
    }
    return open;
  };

  return {
    isOpen: () => open,
    setOpen,
    toggleOpen: () => setOpen(!open),
  };
}
