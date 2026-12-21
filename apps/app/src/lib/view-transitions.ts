// SPDX-License-Identifier: AGPL-3.0-only
// Progressive Same-Document View Transitions guard (#9199): enables smooth route transitions when the browser supports
// document.startViewTransition() and the user has not requested reduced motion, while skipping search-only updates and
// silencing Chromium's AbortError on rapid back-to-back navigations.

export interface ViewTransitionLike {
  ready?: Promise<unknown>;
  finished?: Promise<unknown>;
  updateCallbackDone?: Promise<unknown>;
}

export interface ViewTransitionDocumentLike {
  startViewTransition?: ((callbackOrOptions: unknown) => ViewTransitionLike) | unknown;
}

export interface ViewTransitionWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
}

export interface RouteViewTransitionChange {
  fromLocation?: { pathname?: string } | undefined;
  toLocation?: { pathname?: string } | undefined;
  pathChanged: boolean;
}

function topLevelSection(pathname: string | undefined): string {
  if (!pathname) return '';
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length >= 2) return `/${parts[0]}/${parts[1]}`;
  return `/${parts[0] ?? ''}`;
}

const patchedDocuments = new WeakSet<object>();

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
 * Wraps document.startViewTransition once so skipped transitions on rapid back-to-back navigations
 * ("AbortError: Transition was skipped. New ViewTransition started") never surface as unhandled rejections.
 */
export function installSafeViewTransition(
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
): void {
  if (!doc || typeof doc.startViewTransition !== 'function') return;
  if (patchedDocuments.has(doc)) return;
  patchedDocuments.add(doc);
  const original = (doc.startViewTransition as (arg: unknown) => ViewTransitionLike).bind(doc);
  doc.startViewTransition = (arg: unknown): ViewTransitionLike => {
    const transition = original(arg);
    void transition?.ready?.catch(() => {});
    void transition?.finished?.catch(() => {});
    return transition;
  };
}

/**
 * Resolves TanStack Router view transition types for a navigation.
 * Returns false on initial load (no fromLocation), search-param-only changes, same-section master/detail stepping
 * (e.g. /<slug>/inbox <-> /<slug>/inbox/$id or J/K proposal triage), or when View Transitions are unsupported /
 * reduced-motion is active.
 */
export function resolveViewTransitionTypes(
  change: RouteViewTransitionChange,
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
  win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): string[] | false {
  if (!change.fromLocation || !change.pathChanged) return false;
  if (
    change.fromLocation.pathname &&
    change.toLocation?.pathname &&
    topLevelSection(change.fromLocation.pathname) === topLevelSection(change.toLocation.pathname)
  ) {
    return false;
  }
  if (!supportsViewTransitions(doc, win)) return false;
  return ['route-change'];
}

/** Builds the TanStack Router defaultViewTransition option with progressive enhancement and reduced-motion guard. */
export function buildDefaultViewTransitionOption(
  doc: ViewTransitionDocumentLike | undefined = typeof document !== 'undefined' ? document : undefined,
  win: ViewTransitionWindowLike | undefined = typeof window !== 'undefined' ? window : undefined,
): false | { types: (change: RouteViewTransitionChange) => string[] | false } {
  if (!supportsViewTransitions(doc, win)) return false;
  installSafeViewTransition(doc);
  return {
    types: (change) => resolveViewTransitionTypes(change, doc, win),
  };
}
