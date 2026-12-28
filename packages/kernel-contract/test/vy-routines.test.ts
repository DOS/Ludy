// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { computeNextRoutineRunAt, parseRoutineCron } from '../src/vy-routines.ts';

describe('Vy Routines cron parsing and schedule expansion', () => {
  it('expands start/step syntax up to the field maximum', () => {
    const parsed = parseRoutineCron('0 8/2 * * *');
    expect(parsed).not.toBeNull();
    expect([...parsed!.hours].sort((a, b) => a - b)).toEqual([8, 10, 12, 14, 16, 18, 20, 22]);

    // 2026-12-28T08:00:00+07:00 -> next run is 2026-12-28T10:00:00+07:00 (03:00:00Z).
    const next = computeNextRoutineRunAt(
      'custom_cron',
      '0 8/2 * * *',
      'Asia/Ho_Chi_Minh',
      new Date('2026-12-28T01:00:00.000Z'),
    );
    expect(next?.toISOString()).toBe('2026-12-28T03:00:00.000Z');
  });

  it('rejects sub-hourly minute expressions', () => {
    expect(parseRoutineCron('*/15 * * * *')).toBeNull();
    expect(parseRoutineCron('0,30 8 * * *')).toBeNull();
  });
});
