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

function sanitizeLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    out += value.charAt(i);
  }
  return out.trim();
}

function isDocumentLike(value: unknown): value is PopupDisclosureDocumentLike {
  return typeof value === 'object' && value !== null && 'activeElement' in value;
}

function resolveActiveElement(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
): Node | null {
  const root = body.getRootNode?.();
  if (isDocumentLike(root)) {
    return root.activeElement ?? null;
  }
  const doc =
    body.ownerDocument ??
    toggle.ownerDocument ??
    (typeof document !== 'undefined' ? document : null);
  return doc?.activeElement ?? null;
}

function rescueFocusIfInsideBody(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
): void {
  if (typeof body.contains !== 'function' || typeof toggle.focus !== 'function') {
    return;
  }
  const active = resolveActiveElement(toggle, body);
  if (active !== null && !Object.is(active, toggle) && body.contains(active)) {
    toggle.focus();
  }
}

function resolveBodyId(body: PopupDisclosureBodyTarget): string {
  const candidates = [body.id, body.getAttribute?.('id')];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.length === 0) continue;
    if (sanitizeLabel(candidate) === candidate && !/\s/.test(candidate)) {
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
  if (typeof toggle.getAttribute === 'function') {
    const existing = toggle.getAttribute('aria-controls');
    if (existing !== null && sanitizeLabel(existing) !== '') {
      return;
    }
  } else if (typeof toggle.hasAttribute === 'function' && toggle.hasAttribute('aria-controls')) {
    return;
  }
  toggle.setAttribute('aria-controls', bodyId);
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
    if (typeof body.removeAttribute === 'function') {
      body.removeAttribute('aria-hidden');
      body.removeAttribute('inert');
    } else {
      body.setAttribute('aria-hidden', 'false');
    }
    if ('inert' in body) {
      body.inert = false;
    }
  } else {
    body.setAttribute('aria-hidden', 'true');
    body.setAttribute('inert', '');
    if ('inert' in body) {
      body.inert = true;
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
