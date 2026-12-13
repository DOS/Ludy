// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for halfOf decimal.js money halving in conversations-worker (#8209).
import { describe, expect, it } from 'vitest';
import { halfOf } from '../src/conversations-worker.ts';

describe('halfOf', () => {
  it('halves whole and even decimal amounts to six decimal places', () => {
    expect(halfOf('20')).toBe('10.000000');
    expect(halfOf('0')).toBe('0.000000');
    expect(halfOf('0.000002')).toBe('0.000001');
    expect(halfOf('1.5')).toBe('0.750000');
  });

  it('rounds odd micro amounts down so drafts never exceed half the daily cap', () => {
    expect(halfOf('0.000003')).toBe('0.000001');
    expect(halfOf('0.000001')).toBe('0.000000');
    expect(halfOf('1.000005')).toBe('0.500002');
    expect(halfOf('0.0000039')).toBe('0.000001');
  });

  it('handles large amounts without scientific notation and clamps negatives to zero', () => {
    expect(halfOf('99999999999999')).toBe('49999999999999.500000');
    expect(halfOf('-5')).toBe('0.000000');
  });
});
