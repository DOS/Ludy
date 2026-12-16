// SPDX-License-Identifier: AGPL-3.0-only
// Progressive Same-Document View Transitions guard (#9199): enables smooth route transitions when the browser supports
// document.startViewTransition() and the user has not requested reduced motion, while skipping search-only updates.

export interface ViewTransitionDocumentLike {
  startViewTransition?: unknown;
}

export interface ViewTransitionWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
}

export interface RouteViewTransitionChange {
  pathChanged: boolean;
}

/** Returns true when the user has enabled prefers-reduced-motion: reduce. */
export function prefersReducedMotion(win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined): boolean {
  try {
    return Boolean(win?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

/** Returns true when same-document View Transitions are supported and allowed by motion preferences. */
export function supportsViewTransitions(
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
  win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): boolean {
  return typeof doc?.startViewTransition === 'function' && !prefersReducedMotion(win);
}

/**
 * Resolves TanStack Router view transition types for a navigation.
 * Returns false on search-param-only changes or when View Transitions are unsupported / reduced-motion is active.
 */
export function resolveViewTransitionTypes(
  change: RouteViewTransitionChange,
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
  win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): string[] | false {
  if (!change.pathChanged) return false;
  if (!supportsViewTransitions(doc, win)) return false;
  return ['route-change'];
}

/** Builds the TanStack Router defaultViewTransition option with progressive enhancement and reduced-motion guard. */
export function buildDefaultViewTransitionOption(
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
  win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): false | { types: (change: RouteViewTransitionChange) => string[] | false } {
  if (!supportsViewTransitions(doc, win)) return false;
  return {
    types: (change) => resolveViewTransitionTypes(change, doc, win),
  };
}
