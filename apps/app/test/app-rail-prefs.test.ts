// SPDX-License-Identifier: AGPL-3.0-only
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useAppRailCollapsed } from '../src/lib/app-rail-prefs.ts';

describe('app-rail-prefs', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  it('defaults to true when empty', () => {
    const { result } = renderHook(() => useAppRailCollapsed());
    expect(result.current[0]).toBe(true);
  });

  it('reads 1 as true and 0 as false', () => {
    window.localStorage.setItem('ludy-app-rail-collapsed', '0');
    const { result, unmount } = renderHook(() => useAppRailCollapsed());
    expect(result.current[0]).toBe(false);
    unmount();
    
    window.localStorage.setItem('ludy-app-rail-collapsed', '1');
    const { result: r2 } = renderHook(() => useAppRailCollapsed());
    expect(r2.current[0]).toBe(true);
  });

  it('updates storage on set', () => {
    const { result } = renderHook(() => useAppRailCollapsed());
    act(() => {
      result.current[1](false);
    });
    expect(result.current[0]).toBe(false);
    expect(window.localStorage.getItem('ludy-app-rail-collapsed')).toBe('0');
  });

  it('handles function updates', () => {
    const { result } = renderHook(() => useAppRailCollapsed());
    act(() => {
      result.current[1]((prev) => !prev);
    });
    expect(result.current[0]).toBe(false); // default true -> false
    expect(window.localStorage.getItem('ludy-app-rail-collapsed')).toBe('0');
  });

  it('handles quota errors gracefully', () => {
    const setItem = window.localStorage.setItem;
    window.localStorage.setItem = () => { throw new Error('Quota'); };
    
    const { result } = renderHook(() => useAppRailCollapsed());
    act(() => {
      result.current[1](false);
    });
    expect(result.current[0]).toBe(false); // memory updated
    
    window.localStorage.setItem = setItem;
  });
});
