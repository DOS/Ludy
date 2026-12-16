// SPDX-License-Identifier: AGPL-3.0-only
// Waits until the page has stopped moving, so an axe scan reads the colours the user ends up seeing and not a frame of a fade or a view transition (#9328).
// axe's colour-contrast rule blends the text with what is behind it at the moment of the scan, so a card that is still fading in (opacity below 1) or a page
// cross-fading between two views reports a contrast the user never sees. This does not touch any rule and does not retry a scan: it only lets the motion end first.
import type { Page } from '@playwright/test';

// Resolves once no finite animation, transition or view-transition pseudo-element animation is pending or running in the document, and a frame later still none
// is. An animation that repeats for ever (a spinner) is not waited for: it never ends, and the scan must not hang on it. The wait is bounded by the test's own timeout.
export async function waitForMotionSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const endless = (a: Animation): boolean => {
      const timing = a.effect?.getTiming();
      return timing !== undefined && timing.iterations === Infinity;
    };
    const frame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    const busy = (): Animation[] =>
      document.getAnimations().filter((a) => !endless(a) && (a.playState === 'running' || a.pending));
    // Two quiet frames in a row: an animation or a transition can start in the frame after the one that ended another.
    let quiet = 0;
    while (quiet < 2) {
      const running = busy();
      if (running.length === 0) {
        quiet += 1;
        await frame();
      } else {
        quiet = 0;
        await Promise.allSettled(running.map((a) => a.finished));
      }
    }
  });
}
