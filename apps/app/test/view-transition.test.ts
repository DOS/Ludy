// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startSafeViewTransition } from '../src/lib/view-transition.ts';

describe('startSafeViewTransition', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bypasses transition when startViewTransition is absent', () => {
    // Ensure document.startViewTransition is undefined
    vi.stubGlobal('document', {});
    
    let updated = false;
    startSafeViewTransition(() => {
      updated = true;
    });
    
    expect(updated).toBe(true);
  });

  it('bypasses transition under prefers-reduced-motion: reduce', () => {
    vi.stubGlobal('window', {
      matchMedia: (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' })
    });
    
    const startSpy = vi.fn();
    vi.stubGlobal('document', { startViewTransition: startSpy });

    let updated = false;
    startSafeViewTransition(() => {
      updated = true;
    });

    expect(updated).toBe(true);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it('catches AbortError on ready and finished promises without unhandled rejection', () => {
    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false })
    });
    
    let _updateCalled = false;
    const update = () => { _updateCalled = true; };

    // Simulate an aborted transition that rejects ready/finished promises
    const startSpy = vi.fn().mockImplementation(() => {
      return {
        ready: Promise.reject(new Error('AbortError')),
        finished: Promise.reject(new Error('AbortError')),
      };
    });
    vi.stubGlobal('document', { startViewTransition: startSpy });

    // This should execute without throwing synchronously or leaving unhandled rejections
    startSafeViewTransition(update);

    expect(startSpy).toHaveBeenCalledWith(update);
  });
});
