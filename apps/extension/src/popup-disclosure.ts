// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight disclosure state and toggle controller for collapsible sections in the Ludy extension popup.

export interface PopupDisclosureToggleTarget {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
}

export interface PopupDisclosureBodyTarget {
  setAttribute(name: string, value: string): void;
  removeAttribute?(name: string): void;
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

/** Synchronizes aria-expanded, data-open, inert, and accessible labels for a grid disclosure. */
export function applyPopupDisclosureState(
  toggle: PopupDisclosureToggleTarget,
  body: PopupDisclosureBodyTarget,
  open: boolean,
  labels: { collapseLabel: string; expandLabel: string; sectionLabel: string },
): boolean {
  const actionLabel = open ? labels.collapseLabel : labels.expandLabel;
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  toggle.textContent = actionLabel;
  toggle.setAttribute('aria-label', `${actionLabel}: ${labels.sectionLabel}`);
  body.setAttribute('data-open', open ? 'true' : 'false');
  if (open) {
    body.removeAttribute?.('inert');
  } else {
    body.setAttribute('inert', '');
  }
  return open;
}

/** Creates a click handler that toggles disclosure state cleanly without re-rendering the entire popup. */
export function createPopupDisclosureController(config: PopupDisclosureConfig): {
  isOpen: () => boolean;
  toggleOpen: () => boolean;
} {
  let open = config.initialOpen;
  applyPopupDisclosureState(config.toggle, config.body, open, config);
  return {
    isOpen: () => open,
    toggleOpen: () => {
      open = applyPopupDisclosureState(config.toggle, config.body, !open, config);
      config.onToggle?.(open);
      return open;
    },
  };
}
