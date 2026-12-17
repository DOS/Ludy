// SPDX-License-Identifier: AGPL-3.0-only
// Non-animated ResizeObserver + onScroll edge fade helper for horizontally scrollable HR tables
// (never uses CSS animation-timeline: scroll() which can deadlock Playwright getAnimations().finished).
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

export interface ScrollFadeState {
  start: boolean;
  end: boolean;
}

export const SCROLL_FRAME_FOCUS_CLASS =
  'relative w-full rounded-md has-[[data-slot=table-container]:focus-visible]:outline-2 has-[[data-slot=table-container]:focus-visible]:outline-offset-2 has-[[data-slot=table-container]:focus-visible]:outline-ring has-[[data-slot=table-container]:focus-visible]:ring-3 has-[[data-slot=table-container]:focus-visible]:ring-ring/50';

export function computeHorizontalScrollFade(metrics: {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}): ScrollFadeState {
  const maxScroll = metrics.scrollWidth - metrics.clientWidth;
  if (maxScroll <= 4) {
    return { start: false, end: false };
  }
  return {
    start: metrics.scrollLeft > 4,
    end: metrics.scrollLeft < maxScroll - 4,
  };
}

export function buildHorizontalScrollMask(fade: ScrollFadeState): CSSProperties | undefined {
  if (!fade.start && !fade.end) return undefined;
  const startStop = fade.start ? 'transparent 0, var(--foreground) 24px' : 'var(--foreground) 0';
  const endStop = fade.end
    ? 'var(--foreground) calc(100% - 24px), transparent 100%'
    : 'var(--foreground) 100%';
  const mask = `linear-gradient(to right, ${startStop}, ${endStop})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

export function useHorizontalScrollFade(measureKey?: unknown) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [fade, setFade] = useState<ScrollFadeState>({ start: false, end: false });

  const updateFade = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const next = computeHorizontalScrollFade(el);
    setFade((cur) => (cur.start === next.start && cur.end === next.end ? cur : next));
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateFade();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateFade);
    ro.observe(el);

    let observedChild: Element | null = null;
    const observeChild = () => {
      if (observedChild) {
        ro.unobserve(observedChild);
      }
      observedChild = el.firstElementChild;
      if (observedChild) {
        ro.observe(observedChild);
      }
    };
    observeChild();

    const mo =
      typeof MutationObserver !== 'undefined'
        ? new MutationObserver(() => {
            updateFade();
            observeChild();
          })
        : null;
    mo?.observe(el, { childList: true });

    return () => {
      ro.disconnect();
      mo?.disconnect();
    };
  }, [measureKey, updateFade]);

  const maskStyle = useMemo(() => buildHorizontalScrollMask(fade), [fade]);
  const hasMask = fade.start || fade.end;

  return {
    scrollRef,
    fade,
    hasMask,
    onScroll: updateFade,
    maskStyle,
    unmaskedContainerClassName: 'focus-visible:outline-none focus-visible:ring-0',
  };
}
