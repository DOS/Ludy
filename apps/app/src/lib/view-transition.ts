// SPDX-License-Identifier: AGPL-3.0-only

export function startSafeViewTransition(update: () => void | Promise<void>): void {
  if (
    typeof document === 'undefined' ||
    typeof document.startViewTransition !== 'function' ||
    (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  ) {
    void update();
    return;
  }
  
  const t = document.startViewTransition(update);
  t?.ready?.catch(() => {});
  t?.finished?.catch(() => {});
}
