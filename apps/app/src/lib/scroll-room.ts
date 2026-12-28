// Room for a bar that stays on screen (WCAG 2.4.11, DESIGN.md §7, #1575): when the keyboard moves the focus, the browser
// scrolls the focused control into view, and a sticky or fixed bar must not then cover it. The bar's height, measured
// (it wraps, and a bar hidden at this width measures 0), becomes the scroll padding of the box that scrolls under it:
// the page (and desktop app-shell inner scroller for bottom bars, #13348) by default, or a scroll box of its own (a table under its pinned header row).
import { useLayoutEffect, type RefObject } from 'react';

export const APP_SHELL_SCROLLER_SELECTOR = '[data-app-shell-scroller]';

export function useScrollRoom(bar: RefObject<HTMLElement | null>, side: 'top' | 'bottom', scroller?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const property = side === 'top' ? 'scroll-padding-top' : 'scroll-padding-bottom';
    const targets: HTMLElement[] = [];
    if (scroller) {
      if (scroller.current) targets.push(scroller.current);
    } else {
      targets.push(document.documentElement);
      if (side === 'bottom' && typeof document.querySelector === 'function') {
        const shellScroller = document.querySelector<HTMLElement>(APP_SHELL_SCROLLER_SELECTOR);
        if (shellScroller && shellScroller !== document.documentElement) {
          targets.push(shellScroller);
        }
      }
    }
    if (targets.length === 0) return;
    // The rendered height, rounded up: offsetHeight rounds, and a fraction of a pixel short would leave a sliver under the bar.
    const measure = () => {
      const px = `${Math.ceil(el.getBoundingClientRect().height)}px`;
      for (const box of targets) box.style.setProperty(property, px);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => {
      observer.disconnect();
      for (const box of targets) box.style.removeProperty(property);
    };
  }, [bar, side, scroller]);
}
