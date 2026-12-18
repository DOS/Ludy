// SPDX-License-Identifier: AGPL-3.0-only
// A copy button's feedback (#9743): copies the text, says "copied" or "could not copy" in a live region for a few
// seconds, ignores the result of an older click that finishes after a newer one, and clears its timer on unmount.
import { useCallback, useEffect, useRef, useState } from 'react';
import { copyTextWithFallback } from './project-calendar-ics.ts';

export type CopyState = 'idle' | 'copied' | 'failed';
const FEEDBACK_MS = 4000;

export function useCopyFeedback(copy: (text: string) => Promise<boolean> = copyTextWithFallback): { state: CopyState; run: (text: string) => void } {
  const [state, setState] = useState<CopyState>('idle');
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      seq.current += 1;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const run = useCallback(
    (text: string) => {
      const mine = ++seq.current;
      void copy(text).then(
        (ok) => {
          if (mine !== seq.current) return;
          setState(ok ? 'copied' : 'failed');
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            if (mine === seq.current) setState('idle');
          }, FEEDBACK_MS);
        },
        () => {
          if (mine === seq.current) setState('failed');
        },
      );
    },
    [copy],
  );
  return { state, run };
}
