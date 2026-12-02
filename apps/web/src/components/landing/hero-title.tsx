// SPDX-License-Identifier: AGPL-3.0-only
'use client';

import { useEffect, useState } from 'react';

// Animated rotating headline suffix with zero layout shift (invisible longest-word grid sizer)
// and static fallback when prefers-reduced-motion is enabled.
export function HeroTitle({ prefix, words }: { prefix: string; words: readonly string[] }) {
  const [shown, setShown] = useState(words[0] ?? '');
  const longestWord = words.reduce((a, b) => (b.length > a.length ? b : a), words[0] ?? '');

  useEffect(() => {
    if (words.length <= 1) return;
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const type = (wordIdx: number, len: number) => {
      if (cancelled) return;
      const target = words[wordIdx] ?? '';
      const nextLen = len + 1;
      setShown(target.slice(0, nextLen));
      if (nextLen < target.length) {
        timer = setTimeout(() => type(wordIdx, nextLen), 85);
      } else {
        timer = setTimeout(() => erase(wordIdx, nextLen), 2000);
      }
    };

    const erase = (wordIdx: number, len: number) => {
      if (cancelled) return;
      const target = words[wordIdx] ?? '';
      if (len > 0) {
        const nextLen = len - 1;
        setShown(target.slice(0, nextLen));
        timer = setTimeout(() => erase(wordIdx, nextLen), 55);
      } else {
        const nextIdx = (wordIdx + 1) % words.length;
        timer = setTimeout(() => type(nextIdx, 0), 250);
      }
    };

    const firstWord = words[0] ?? '';
    timer = setTimeout(() => erase(0, firstWord.length), 2000);

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [words]);

  return (
    <h1
      id="hero-title"
      className="font-display text-[1.75rem] leading-[1.14] font-semibold tracking-[-0.025em] text-fg sm:text-[2.45rem] lg:text-[2.65rem]"
    >
      {prefix}{' '}
      <span className="sr-only">{words[0]}</span>
      <span aria-hidden="true" className="relative inline-grid text-left align-baseline text-accent-ink">
        <span className="invisible col-start-1 row-start-1 whitespace-nowrap select-none">{longestWord}</span>
        <span className="col-start-1 row-start-1 whitespace-nowrap">
          {shown}
          <span className="hero-cursor ml-0.5 inline-block h-[0.82em] w-[2.5px] translate-y-[0.06em] rounded-full bg-accent align-baseline" />
        </span>
      </span>
    </h1>
  );
}
