// SPDX-License-Identifier: AGPL-3.0-only
// A value that follows its source after the source has stayed still for `ms` (#8172). `useDeferredValue` only lowers the priority of a render; it does not wait, so a request made from it still goes out on
// every keystroke. The first render returns the value as it is, so a form that opens with a value reads it at once. Compare the result with the source (`debounced !== value`) to know whether it is still waiting.
import { useEffect, useState } from 'react';

// The timer part, apart from React so it is unit tested: `push` replaces any value still waiting, `cancel` drops it.
export function debounceLatest<T>(apply: (value: T) => void, ms: number): { push: (value: T) => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  return {
    push: (value) => {
      cancel();
      timer = setTimeout(() => {
        timer = null;
        apply(value);
      }, ms);
    },
    cancel,
  };
}

export function useDebouncedValue<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (Object.is(debounced, value)) return;
    const waiting = debounceLatest(setDebounced, ms);
    waiting.push(value);
    return waiting.cancel;
  }, [value, ms, debounced]);
  return debounced;
}
