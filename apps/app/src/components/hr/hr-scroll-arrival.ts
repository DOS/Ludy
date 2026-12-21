// SPDX-License-Identifier: AGPL-3.0-only
// Shared finite arrival highlight + focus + reduced-motion-safe scroll helper for /hr/my and /hr/payroll jumps (#9204, #9015).
import { scrollBehavior } from '../../lib/media.ts';

const ARRIVAL_HIGHLIGHT_CLASSES = [
  'ring-2',
  'ring-primary/50',
  'motion-safe:transition-shadow',
  'motion-safe:duration-300',
] as const;

const ARRIVAL_DURATION_MS = 1200;

interface HighlightState {
  timer: ReturnType<typeof setTimeout>;
  addedClasses: string[];
}

const activeHighlights = new WeakMap<HTMLElement, HighlightState>();

export function clearArrivalHighlight(target: HTMLElement | null | undefined): void {
  if (!target) return;
  const existing = activeHighlights.get(target);
  if (!existing) return;
  clearTimeout(existing.timer);
  for (const cls of existing.addedClasses) {
    target.classList?.remove?.(cls);
  }
  target.removeAttribute?.('data-arrival-highlight');
  activeHighlights.delete(target);
}

export function triggerArrivalHighlight(target: HTMLElement | null | undefined): void {
  if (!target) return;
  clearArrivalHighlight(target);
  const addedClasses: string[] = [];
  for (const cls of ARRIVAL_HIGHLIGHT_CLASSES) {
    if (!target.classList?.contains?.(cls)) {
      target.classList?.add?.(cls);
      addedClasses.push(cls);
    }
  }
  target.setAttribute?.('data-arrival-highlight', 'true');
  const timer = setTimeout(() => {
    for (const cls of addedClasses) {
      target.classList?.remove?.(cls);
    }
    target.removeAttribute?.('data-arrival-highlight');
    activeHighlights.delete(target);
  }, ARRIVAL_DURATION_MS);
  activeHighlights.set(target, { timer, addedClasses });
}

export function scrollAndHighlightTarget(
  target: Element | null | undefined,
  options: { focus?: boolean } = {},
): void {
  if (!target) return;
  target.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
  if (options.focus && typeof (target as HTMLElement).focus === 'function') {
    (target as HTMLElement).focus({ preventScroll: true });
  }
  triggerArrivalHighlight(target as HTMLElement);
}
