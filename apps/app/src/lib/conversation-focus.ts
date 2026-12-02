// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard focus helpers for inline confirmations, inline reveal forms, and post-erase recovery in the conversation inbox (#2358).
// Moving focus synchronously in a layout effect prevents a frame where activeElement falls back to document.body when a trigger or
// confirmation control unmounts, and guards delayed restoration so focus is never stolen after the user moves elsewhere.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

/** Focuses an element if it is mounted and enabled, returning true when focus actually landed on it. */
export function focusElement(el: HTMLElement | null | undefined): boolean {
  if (!el || !el.isConnected) return false;
  if ('disabled' in el && Boolean((el as HTMLButtonElement).disabled)) return false;
  if (el.getAttribute('aria-disabled') === 'true') return false;
  el.focus();
  const doc = el.ownerDocument;
  return doc ? doc.activeElement === el : true;
}

/** True when keyboard focus has fallen off any active control onto document.body, documentElement, or null. */
export function isFocusLost(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): boolean {
  if (!doc) return false;
  const active = doc.activeElement;
  return active === null || active === doc.body || active === doc.documentElement || !active.isConnected;
}

export interface EscapeKeyEventLike {
  key: string;
  nativeEvent?: { isComposing?: boolean } | undefined;
  preventDefault: () => void;
  stopPropagation: () => void;
}

/** Closes an inline confirmation or form on Escape unless a request is in flight or an IME composition is active. */
export function handleInlineEscape(event: EscapeKeyEventLike, onCancel: () => void, disabled = false): void {
  if (event.key !== 'Escape' || disabled || event.nativeEvent?.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  onCancel();
}

export interface InlineDisclosureFocusOptions<
  TOpen extends HTMLElement = HTMLElement,
  TReturn extends HTMLElement = HTMLElement,
> {
  /** Whether the inline confirmation or form is open. */
  open: boolean;
  /** Optional identity that triggers re-focusing the open target when the confirmation switches subjects while open. */
  openKey?: unknown;
  /** Control inside the opened confirmation or form to focus (e.g. Cancel for destructive confirms, or the first input). */
  openTargetRef: RefObject<TOpen | null>;
  /** Trigger or owning control to return focus to once the confirmation or form closes. */
  returnTargetRef: RefObject<TReturn | null>;
  /** Fallback control if the original trigger is no longer mounted or focusable on close. */
  fallbackReturn?: () => HTMLElement | null;
  /** Delays returning focus until true (for example while a trigger is temporarily disabled). */
  returnReady?: boolean;
  /** Set false when closing should not return focus (for example when opening a different conversation). */
  restoreOnClose?: boolean;
  /** When true while open and focus has dropped to body (for example after a disabled confirm button fails), moves focus back to openTargetRef. */
  recoverFocusWhen?: boolean;
}

/**
 * Keeps keyboard focus inside an inline confirmation or form when it opens and returns focus to the trigger when it closes.
 * Never steals focus on initial mount, and never hijacks focus if the user already moved elsewhere while waiting for a pending action.
 */
export function useInlineDisclosureFocus<
  TOpen extends HTMLElement = HTMLElement,
  TReturn extends HTMLElement = HTMLElement,
>({
  open,
  openKey,
  openTargetRef,
  returnTargetRef,
  fallbackReturn,
  returnReady = true,
  restoreOnClose = true,
  recoverFocusWhen = false,
}: InlineDisclosureFocusOptions<TOpen, TReturn>): void {
  const wasOpenRef = useRef(false);
  const lastOpenKeyRef = useRef<unknown>(openKey);
  const pendingReturnRef = useRef(false);
  const fallbackRef = useRef(fallbackReturn);
  fallbackRef.current = fallbackReturn;

  useIsomorphicLayoutEffect(() => {
    if (open) {
      const openedNow = !wasOpenRef.current || !Object.is(lastOpenKeyRef.current, openKey);
      wasOpenRef.current = true;
      lastOpenKeyRef.current = openKey;
      pendingReturnRef.current = false;
      const openEl = openTargetRef.current;
      if (openedNow || (recoverFocusWhen && isFocusLost(openEl?.ownerDocument))) {
        focusElement(openEl);
      }
      return;
    }

    if (wasOpenRef.current) {
      wasOpenRef.current = false;
      lastOpenKeyRef.current = openKey;
      pendingReturnRef.current = restoreOnClose;
    }

    if (!pendingReturnRef.current || !returnReady) return;

    const returnEl = returnTargetRef.current;
    const doc = returnEl?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document);
    const active = doc?.activeElement ?? null;
    if (!isFocusLost(doc) && active !== returnEl) {
      pendingReturnRef.current = false;
      return;
    }

    if (focusElement(returnEl) || focusElement(fallbackRef.current?.())) {
      pendingReturnRef.current = false;
    }
  }, [open, openKey, openTargetRef, returnTargetRef, returnReady, restoreOnClose, recoverFocusWhen]);
}

/** Focuses the active conversation status tab inside the list pane, falling back to any mounted tab. */
export function focusConversationStatusTab(container: ParentNode | null, status: string): boolean {
  if (!container) return false;
  const active = container.querySelector<HTMLElement>(`[data-testid="conversation-tab-${status}"]`);
  if (focusElement(active)) return true;
  const selected = container.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (focusElement(selected)) return true;
  return focusElement(container.querySelector<HTMLElement>('[role="tab"]'));
}

/**
 * Schedules focus onto the active status tab after a thread unmounts (such as a completed customer erase).
 * Works both when the list pane is already visible (desktop split view) and when it mounts on the next commit (mobile).
 */
export function usePendingStatusTabFocus(
  containerRef: RefObject<HTMLElement | null>,
  status: string,
  ready: boolean,
): () => void {
  const pendingRef = useRef(false);
  const [requestSeq, setRequestSeq] = useState(0);

  const requestFocus = useCallback(() => {
    pendingRef.current = true;
    setRequestSeq((n) => n + 1);
  }, []);

  useIsomorphicLayoutEffect(() => {
    if (!pendingRef.current || !ready) return;
    if (focusConversationStatusTab(containerRef.current, status)) {
      pendingRef.current = false;
    }
  }, [containerRef, status, ready, requestSeq]);

  return requestFocus;
}
