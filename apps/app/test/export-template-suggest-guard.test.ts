// SPDX-License-Identifier: AGPL-3.0-only
// Ly's export template suggestion lands only on the draft that asked (#8114).
import { describe, expect, it } from 'vitest';
import { createSuggestGuard } from '../src/lib/export-template-suggest-guard.ts';

describe('export template suggest guard', () => {
  it('applies an answer while the draft that asked is still active', () => {
    const guard = createSuggestGuard();
    const token = guard.capture();
    const applied: string[] = [];
    expect(guard.applyIfCurrent(token, () => applied.push('answer'))).toBe(true);
    expect(applied).toEqual(['answer']);
  });

  it('drops an answer silently once the draft changed, was cancelled or the drawer closed', () => {
    const guard = createSuggestGuard();
    const token = guard.capture();
    guard.invalidate();
    const applied: string[] = [];
    expect(guard.applyIfCurrent(token, () => applied.push('stale'))).toBe(false);
    expect(applied).toEqual([]);
  });

  it('still applies the answer of a request made after the draft changed', () => {
    const guard = createSuggestGuard();
    const stale = guard.capture();
    guard.invalidate();
    const fresh = guard.capture();
    const applied: string[] = [];
    expect(guard.applyIfCurrent(stale, () => applied.push('stale'))).toBe(false);
    expect(guard.applyIfCurrent(fresh, () => applied.push('fresh'))).toBe(true);
    expect(applied).toEqual(['fresh']);
  });
});
