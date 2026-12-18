// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { backupFileName, formatPendingTimestamp, pendingMetaParts, retryAllSequentially } from '../src/pending-recovery.ts';

const AT = new Date(2026, 11, 5, 9, 7).getTime();

describe('pending recovery helpers', () => {
  it('formats the recorded time as dd/mm HH:mm', () => {
    expect(formatPendingTimestamp(AT)).toBe('05/12 09:07');
    expect(formatPendingTimestamp(Number.NaN)).toBe('');
  });

  it('describes kind, duration and time', () => {
    expect(pendingMetaParts({ kind: 'video', elapsedMs: 65_000, startedAt: AT })).toEqual({ kind: 'video', duration: '01:05', recordedAt: '05/12 09:07' });
    expect(pendingMetaParts({ kind: 'audio', elapsedMs: 3_725_000, startedAt: AT }).duration).toBe('1:02:05');
  });

  it('builds a safe backup file name', () => {
    expect(backupFileName('Họp tuần', AT)).toBe('Họp tuần-20261205-0907.webm');
    const bad = backupFileName('../..\\evil:"name"?*\u0000<x>|', AT);
    expect(bad).not.toMatch(/[\\/:"?*<>|]/);
    expect(bad.includes('\u0000')).toBe(false);
    expect(bad.startsWith('.')).toBe(false);
    expect(bad.endsWith('-20261205-0907.webm')).toBe(true);
    expect(backupFileName('   ', AT)).toBe('meeting-20261205-0907.webm');
    expect(backupFileName('x'.repeat(500), AT).length).toBeLessThanOrEqual(60 + '-20261205-0907.webm'.length);
  });
});

describe('retryAllSequentially', () => {
  it('uploads in order, one at a time, with progress', async () => {
    const order: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const progress: string[] = [];
    const r = await retryAllSequentially(
      ['a', 'b', 'c'],
      async (x) => {
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await Promise.resolve();
        order.push(x);
        running -= 1;
        return { ok: true as const };
      },
      () => false,
      (n, t) => progress.push(`${n}/${t}`),
    );
    expect(order).toEqual(['a', 'b', 'c']);
    expect(maxRunning).toBe(1);
    expect(progress).toEqual(['1/3', '2/3', '3/3']);
    expect(r).toEqual({ uploaded: 3, total: 3, stopped: false, cancelled: false, failureMessage: null });
  });

  it('stops at the first failure and keeps its message', async () => {
    const seen: string[] = [];
    const r = await retryAllSequentially(
      ['a', 'b', 'c'],
      async (x) => {
        seen.push(x);
        return x === 'b' ? { ok: false as const, message: 'boom' } : { ok: true as const };
      },
      () => false,
      () => undefined,
    );
    expect(seen).toEqual(['a', 'b']);
    expect(r).toMatchObject({ uploaded: 1, total: 3, stopped: true, cancelled: false, failureMessage: 'boom' });
  });

  it('stops when cancelled (org switch or sign-out) before the next upload', async () => {
    let cancelled = false;
    const seen: string[] = [];
    const r = await retryAllSequentially(
      ['a', 'b', 'c'],
      async (x) => {
        seen.push(x);
        cancelled = true;
        return { ok: true as const };
      },
      () => cancelled,
      () => undefined,
    );
    expect(seen).toEqual(['a']);
    expect(r).toMatchObject({ stopped: true, cancelled: true });
  });
});
