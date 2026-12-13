// SPDX-License-Identifier: AGPL-3.0-only
// Home mount bootstrap & below-the-fold deferral helpers (#8386):
// - Eliminates sequential `me.get` waterfalls for org-scoped bootstrap reads (`org.get`, `ai.meter`, `homeLayout.get`)
//   when route params already identify the active org slug.
// - Defers below-the-fold summary block RPCs until core above-the-fold Home reads settle, then activates via
//   IntersectionObserver (near viewport) or a short idle fallback so hidden blocks never fetch and non-scrolling flows stay crisp.
import { useEffect, useRef, useState, type RefObject } from 'react';

const DEFAULT_IDLE_FALLBACK_MS = 350;
const VIEWPORT_ROOT_MARGIN = '200px 0px';

/**
 * True when route params already provide an org slug and `me.get` has not definitively rejected membership.
 * Allows org-scoped Home bootstrap queries to start in parallel with `me.get` instead of waiting on a sequential round-trip.
 */
export function canBootstrapOrgQueries(input: {
  slug: string | undefined;
  meResolved: boolean;
  hasOrgMembership: boolean;
}): boolean {
  if (!input.slug || input.slug.trim() === '') return false;
  return !input.meResolved || input.hasOrgMembership;
}

/**
 * True once the core above-the-fold Home queries (`org.overview`, `today.list`, and `overview.homeLayout.get`)
 * have settled (succeeded or errored). Below-the-fold blocks wait for this gate so they do not compete with
 * initial above-the-fold paint and so blocks hidden by `homeLayout` never fire RPCs.
 */
export function isHomeBootstrapSettled(input: {
  overviewSettled: boolean;
  todaySettled: boolean;
  layoutSettled: boolean;
}): boolean {
  return input.overviewSettled && input.todaySettled && input.layoutSettled;
}

interface IdleCallbackWindow {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
}

/**
 * Defers secondary/below-the-fold Home section fetches until core Home bootstrap queries settle, then triggers
 * as soon as the section enters within 200px of the viewport or after a short idle fallback.
 * Always ready immediately during SSR (`typeof window === 'undefined'`).
 */
export function useDeferredHomeSection({
  bootstrapSettled,
  resetKey,
  idleFallbackMs = DEFAULT_IDLE_FALLBACK_MS,
}: {
  bootstrapSettled: boolean;
  resetKey: string;
  idleFallbackMs?: number;
}): { ref: RefObject<HTMLElement | null>; ready: boolean } {
  const ref = useRef<HTMLElement | null>(null);
  const [activatedFor, setActivatedFor] = useState<string | null>(() => (typeof window === 'undefined' ? resetKey : null));
  const ready = typeof window === 'undefined' || activatedFor === resetKey;

  useEffect(() => {
    if (ready || !bootstrapSettled) return;

    let cancelled = false;
    const activate = () => {
      if (!cancelled) setActivatedFor(resetKey);
    };

    let observer: IntersectionObserver | null = null;
    const el = ref.current;
    if (el && typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            observer?.disconnect();
            activate();
          }
        },
        { rootMargin: VIEWPORT_ROOT_MARGIN },
      );
      observer.observe(el);
    }

    const win = window as unknown as IdleCallbackWindow;
    let idleId: number | null = null;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    if (typeof win.requestIdleCallback === 'function') {
      idleId = win.requestIdleCallback(activate, { timeout: idleFallbackMs });
    } else {
      timerId = setTimeout(activate, idleFallbackMs);
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
      if (idleId !== null && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    };
  }, [bootstrapSettled, idleFallbackMs, ready, resetKey]);

  return { ref, ready };
}
