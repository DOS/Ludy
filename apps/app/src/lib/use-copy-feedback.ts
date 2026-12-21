// SPDX-License-Identifier: AGPL-3.0-only
// A copy button's feedback (#9743): copies the text, says "copied" or "could not copy" in a live region for a few
// seconds, ignores the result of an older click that finishes after a newer one, and clears its timer on unmount.
// `reset` drops the feedback (and any copy still running) when what the button copies changes, as another meeting or week.
import { useCallback, useEffect, useRef, useState } from 'react';
import { copyTextWithFallback } from './project-calendar-ics.ts';

export type CopyState = 'idle' | 'copied' | 'failed';
const FEEDBACK_MS = 4000;

export function useCopyFeedback(copy: (text: string) => Promise<boolean> = copyTextWithFallback): { state: CopyState; run: (text: string) => void; reset: () => void } {
  const [state, setState] = useState<CopyState>('idle');
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(false);
  const copyRef = useRef(copy);
  copyRef.current = copy;

  const clearTimer = useCallback(() => {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seq.current += 1;
      clearTimer();
    };
  }, [clearTimer]);

  const run = useCallback(
    (text: string) => {
      if (!mountedRef.current) return;
      const mine = ++seq.current;
      clearTimer();
      const settle = (ok: unknown) => {
        if (!mountedRef.current || mine !== seq.current) return;
        setState(ok === true ? 'copied' : 'failed');
        clearTimer();
        const handle = setTimeout(() => {
          if (timer.current === handle) timer.current = null;
          if (!mountedRef.current || mine !== seq.current) return;
          setState('idle');
        }, FEEDBACK_MS);
        timer.current = handle;
      };
      if (typeof text !== 'string' || text.length === 0) {
        settle(false);
        return;
      }
      const copyFn = copyRef.current;
      if (typeof copyFn !== 'function') {
        settle(false);
        return;
      }
      let result: Promise<unknown>;
      try {
        result = Promise.resolve(copyFn(text));
      } catch {
        settle(false);
        return;
      }
      void result.then(
        (ok) => settle(ok),
        () => settle(false),
      );
    },
    [clearTimer],
  );

  const reset = useCallback(() => {
    seq.current += 1;
    clearTimer();
    if (mountedRef.current) setState('idle');
  }, [clearTimer]);

  return { state, run, reset };
}
