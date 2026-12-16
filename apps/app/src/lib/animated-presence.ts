// SPDX-License-Identifier: AGPL-3.0-only
// Shared CSS-transition exit retention hook that unmounts synchronously under
// prefers-reduced-motion, SSR, or non-transitioning environments (such as unit DOM stubs).
import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';

export interface AnimatedPresenceState {
  mounted: boolean;
  closing: boolean;
  entering: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function readMaxTransitionMs(el: HTMLElement | null): number {
  if (!el || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return 0;
  const computed = window.getComputedStyle(el);
  const raw =
    typeof computed?.transitionDuration === 'string' && computed.transitionDuration.length > 0
      ? computed.transitionDuration
      : typeof computed?.getPropertyValue === 'function'
        ? computed.getPropertyValue('transition-duration')
        : '';
  if (!raw) return 0;
  let maxMs = 0;
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const val = Number.parseFloat(trimmed);
    if (!Number.isFinite(val) || val <= 0) continue;
    const ms = trimmed.endsWith('ms') ? val : val * 1000;
    if (ms > maxMs) maxMs = ms;
  }
  return maxMs;
}

export function useAnimatedPresence(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  fallbackDurationMs = 220,
): AnimatedPresenceState {
  const [phase, setPhase] = useState<'closed' | 'opening' | 'open' | 'closing'>(() => (open ? 'open' : 'closed'));
  const [prevOpen, setPrevOpen] = useState(open);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setPhase('opening');
    } else if (phase !== 'closed') {
      setPhase('closing');
    }
  }

  useLayoutEffect(() => {
    if (phase === 'opening') {
      const el = ref.current;
      if (prefersReducedMotion() || readMaxTransitionMs(el) <= 0 || typeof window.requestAnimationFrame !== 'function') {
        setPhase('open');
        return;
      }
      const rafId = window.requestAnimationFrame(() => {
        setPhase((current) => (current === 'opening' ? 'open' : current));
      });
      return () => window.cancelAnimationFrame(rafId);
    }
    if (phase !== 'closing') return;

    const el = ref.current;
    const transitionMs = readMaxTransitionMs(el);
    if (!el || prefersReducedMotion() || transitionMs <= 0) {
      setPhase('closed');
      return;
    }

    const finish = () => setPhase((current) => (current === 'closing' ? 'closed' : current));
    const onEnd = (event: TransitionEvent) => {
      if (event.target === el) finish();
    };
    el.addEventListener('transitionend', onEnd);
    const timer = window.setTimeout(finish, Math.max(transitionMs, fallbackDurationMs) + 40);
    return () => {
      el.removeEventListener('transitionend', onEnd);
      window.clearTimeout(timer);
    };
  }, [phase, ref, fallbackDurationMs]);

  useEffect(() => {
    if (!open && phase === 'opening') {
      setPhase('closed');
    }
  }, [open, phase]);

  return {
    mounted: open || phase === 'closing',
    closing: !open && phase === 'closing',
    entering: open && phase === 'opening',
  };
}
