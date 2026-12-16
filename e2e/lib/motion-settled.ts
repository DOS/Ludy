// SPDX-License-Identifier: AGPL-3.0-only
// Waits until the page has stopped moving, so an axe scan reads the colours the user ends up seeing and not a frame of a fade or a view transition (#9328).
// axe's colour-contrast rule blends the text with what is behind it at the moment of the scan, so a card that is still fading in (opacity below 1) or a page
// cross-fading between two views reports a contrast the user never sees. This does not touch any rule and does not retry a scan: it only lets the motion end first.
import type { Page } from '@playwright/test';

// Resolves once no finite animation, transition or view-transition pseudo-element animation is pending or running in the document, and a frame later still none
// is. An animation that never ends by itself (a spinner, or one driven by scrolling) is not waited for, and the scan must not hang on it. A page that keeps moving fails after 10 seconds, naming what moves.
export async function waitForMotionSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    // Not waited for: an animation that repeats for ever, one with an infinite duration, and a scroll- or view-driven one (`animation-timeline: scroll()`, as the
    // meetings tab strip fade has). The last stays "running" until the user scrolls, so it never ends by itself and does not move while the page is still.
    const endless = (a: Animation): boolean => {
      if (a.timeline !== document.timeline) return true;
      const timing = a.effect?.getTiming();
      return timing !== undefined && (timing.iterations === Infinity || timing.duration === Infinity);
    };
    const frame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const busy = (): Animation[] =>
      document.getAnimations().filter((a) => !endless(a) && (a.playState === 'running' || a.pending));
    // Two quiet frames in a row: an animation or a transition can start in the frame after the one that ended another.
    // A page that is still moving after 10 seconds fails here and names what moves, instead of using up the test's whole budget.
    const deadline = performance.now() + 10_000;
    const nameOf = (a: Animation): string => {
      const target = a.effect instanceof KeyframeEffect ? a.effect.target : null;
      const tag = target instanceof Element ? `${target.tagName.toLowerCase()}.${String(target.className).split(' ')[0] ?? ''}` : 'unknown';
      return `${a.constructor.name} ${(a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? ''} on ${tag}`;
    };
    let quiet = 0;
    while (quiet < 2) {
      const running = busy();
      if (performance.now() > deadline && running.length > 0) {
        throw new Error(`the page is still moving after 10 seconds: ${running.slice(0, 5).map(nameOf).join('; ')}`);
      }
      if (running.length === 0) {
        quiet += 1;
        await frame();
      } else {
        quiet = 0;
        await Promise.race([Promise.allSettled(running.map((a) => a.finished)), new Promise((resolve) => setTimeout(resolve, 250))]);
      }
    }
  });
}
