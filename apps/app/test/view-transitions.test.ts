// SPDX-License-Identifier: AGPL-3.0-only
// Verifies progressive Same-Document View Transitions guards (#9199): browser feature detection, prefers-reduced-motion, and path-only transitions.
import { describe, expect, it } from 'vitest';
import {
  buildDefaultViewTransitionOption,
  installSafeViewTransition,
  prefersReducedMotion,
  resolveViewTransitionTypes,
  supportsViewTransitions,
  type ViewTransitionDocumentLike,
} from '../src/lib/view-transitions.ts';

const withStartViewTransition = { startViewTransition: () => ({ updateCallbackDone: Promise.resolve() }) };
const withoutStartViewTransition = {};

const reducedMotionWindow = {
  matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }),
};
const normalMotionWindow = {
  matchMedia: () => ({ matches: false }),
};

describe('view-transitions guards', () => {
  it('detects prefers-reduced-motion safely', () => {
    expect(prefersReducedMotion(reducedMotionWindow)).toBe(true);
    expect(prefersReducedMotion(normalMotionWindow)).toBe(false);
    expect(prefersReducedMotion(undefined)).toBe(false);
    expect(
      prefersReducedMotion({
        matchMedia: () => {
          throw new Error('blocked');
        },
      }),
    ).toBe(false);
  });

  it('enables View Transitions only when startViewTransition exists and reduced motion is off', () => {
    expect(supportsViewTransitions(withStartViewTransition, normalMotionWindow)).toBe(true);
    expect(supportsViewTransitions(withoutStartViewTransition, normalMotionWindow)).toBe(false);
    expect(supportsViewTransitions(withStartViewTransition, reducedMotionWindow)).toBe(false);
    expect(supportsViewTransitions(undefined, normalMotionWindow)).toBe(false);
  });

  it('skips View Transitions on initial load, same-section stepping, search-param-only changes, and reduced motion', () => {
    const overview = { pathname: '/acme/overview' };
    const inbox = { pathname: '/acme/inbox' };
    const inboxItemA = { pathname: '/acme/inbox/prop-1' };
    const inboxItemB = { pathname: '/acme/inbox/prop-2' };

    expect(resolveViewTransitionTypes({ fromLocation: overview, toLocation: inbox, pathChanged: true }, withStartViewTransition, normalMotionWindow)).toEqual(['route-change']);
    expect(resolveViewTransitionTypes({ fromLocation: undefined, toLocation: inbox, pathChanged: true }, withStartViewTransition, normalMotionWindow)).toBe(false);
    expect(resolveViewTransitionTypes({ fromLocation: inbox, toLocation: inboxItemA, pathChanged: true }, withStartViewTransition, normalMotionWindow)).toBe(false);
    expect(resolveViewTransitionTypes({ fromLocation: inboxItemA, toLocation: inboxItemB, pathChanged: true }, withStartViewTransition, normalMotionWindow)).toBe(false);
    expect(resolveViewTransitionTypes({ fromLocation: overview, toLocation: overview, pathChanged: false }, withStartViewTransition, normalMotionWindow)).toBe(false);
    expect(resolveViewTransitionTypes({ fromLocation: overview, toLocation: inbox, pathChanged: true }, withStartViewTransition, reducedMotionWindow)).toBe(false);
    expect(resolveViewTransitionTypes({ fromLocation: overview, toLocation: inbox, pathChanged: true }, withoutStartViewTransition, normalMotionWindow)).toBe(false);
  });

  it('builds a false defaultViewTransition option when unsupported or reduced motion is active', () => {
    expect(buildDefaultViewTransitionOption(withoutStartViewTransition, normalMotionWindow)).toBe(false);
    expect(buildDefaultViewTransitionOption(withStartViewTransition, reducedMotionWindow)).toBe(false);

    const enabled = buildDefaultViewTransitionOption(withStartViewTransition, normalMotionWindow);
    expect(enabled).not.toBe(false);
    if (enabled !== false) {
      expect(enabled.types({ fromLocation: { pathname: '/acme/overview' }, toLocation: { pathname: '/acme/ledger' }, pathChanged: true })).toEqual(['route-change']);
      expect(enabled.types({ fromLocation: { pathname: '/acme/inbox/1' }, toLocation: { pathname: '/acme/inbox/2' }, pathChanged: true })).toBe(false);
      expect(enabled.types({ fromLocation: undefined, toLocation: { pathname: '/acme/ledger' }, pathChanged: true })).toBe(false);
      expect(enabled.types({ fromLocation: { pathname: '/acme/overview' }, toLocation: { pathname: '/acme/overview' }, pathChanged: false })).toBe(false);
    }
  });

  it('installSafeViewTransition attaches rejection handlers to ready/finished and installs idempotently', async () => {
    let calls = 0;
    const doc: ViewTransitionDocumentLike = {
      startViewTransition: () => {
        calls += 1;
        return {
          ready: Promise.reject(new DOMException('Transition was skipped. New ViewTransition started', 'AbortError')),
          finished: Promise.reject(new DOMException('Transition was skipped. New ViewTransition started', 'AbortError')),
          updateCallbackDone: Promise.resolve(),
        };
      },
    };

    installSafeViewTransition(doc);
    installSafeViewTransition(doc);
    const fn = doc.startViewTransition as (arg: unknown) => { updateCallbackDone?: Promise<unknown> };
    const result = fn(() => {});
    await expect(result.updateCallbackDone).resolves.toBeUndefined();
    expect(calls).toBe(1);
  });
});
