// SPDX-License-Identifier: AGPL-3.0-only
// Page visibility hook (#8202): pauses polling while the browser tab is hidden (`document.hidden === true`) and runs
// an immediate refresh callback when the tab becomes visible again.
import { useEffect, useRef, useSyncExternalStore } from 'react';

export function isDocumentVisible(): boolean {
  return typeof document === 'undefined' ? true : !document.hidden;
}

function subscribeVisibility(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function useDocumentVisible(onBecomeVisible?: () => void): boolean {
  const visible = useSyncExternalStore(subscribeVisibility, isDocumentVisible, () => true);
  const prevVisibleRef = useRef(visible);
  const callbackRef = useRef(onBecomeVisible);
  callbackRef.current = onBecomeVisible;

  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!wasVisible && visible) {
      callbackRef.current?.();
    }
  }, [visible]);

  return visible;
}
