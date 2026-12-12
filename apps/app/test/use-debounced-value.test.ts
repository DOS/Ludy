// SPDX-License-Identifier: AGPL-3.0-only
// The timer behind the invoice form's live check (#8172): only the last value of a burst is applied, after the pause, and a cancelled one is never applied.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { debounceLatest } from '../src/lib/use-debounced-value.ts';

describe('debounceLatest', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('applies only the last value of a burst, once, after the pause', () => {
    const applied: string[] = [];
    const d = debounceLatest<string>((v) => void applied.push(v), 300);
    d.push('1');
    vi.advanceTimersByTime(200);
    d.push('12');
    vi.advanceTimersByTime(200);
    d.push('123');
    vi.advanceTimersByTime(299);
    expect(applied).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(applied).toEqual(['123']);
    vi.advanceTimersByTime(1000);
    expect(applied).toEqual(['123']);
  });

  it('applies each value that stayed still long enough', () => {
    const applied: number[] = [];
    const d = debounceLatest<number>((v) => void applied.push(v), 300);
    d.push(1);
    vi.advanceTimersByTime(300);
    d.push(2);
    vi.advanceTimersByTime(300);
    expect(applied).toEqual([1, 2]);
  });

  it('never applies a value that was cancelled', () => {
    const applied: number[] = [];
    const d = debounceLatest<number>((v) => void applied.push(v), 300);
    d.push(1);
    d.cancel();
    vi.advanceTimersByTime(1000);
    expect(applied).toEqual([]);
  });
});
