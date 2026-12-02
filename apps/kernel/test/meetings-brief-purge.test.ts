// SPDX-License-Identifier: AGPL-3.0-only
// The purge of expired morning briefing prep lines runs in bounded batches until none is due (#5788): a volume above one batch (the old single call deleted 500 rows a night) can no longer pile up,
// and a run that stops at its cap says so. The loop is pure (it takes the one-batch purge as a function), so it is tested without a database; the database test is in meetings-brief-daily.db.test.ts.
import { describe, expect, it } from 'vitest';
import { drainBatches } from '../src/meetings-brief-daily.ts';

// A purge with `due` expired rows that deletes at most the batch asked for, and counts its calls.
function purgeOf(due: number) {
  const state = { left: due, calls: 0 };
  const purgeOnce = async (limit: number): Promise<number> => {
    state.calls += 1;
    const n = Math.min(limit, state.left);
    state.left -= n;
    return n;
  };
  return { state, purgeOnce };
}

describe('drainBatches (#5788)', () => {
  it('deletes more than one batch of due rows and reports drained', async () => {
    const { state, purgeOnce } = purgeOf(1200);
    expect(await drainBatches(purgeOnce, { batchSize: 500, maxBatches: 10 })).toEqual({ deleted: 1200, batches: 3, drained: true });
    expect(state.left).toBe(0);
  });

  it('makes one call and reports drained when nothing is due', async () => {
    const { state, purgeOnce } = purgeOf(0);
    expect(await drainBatches(purgeOnce, { batchSize: 500, maxBatches: 10 })).toEqual({ deleted: 0, batches: 1, drained: true });
    expect(state.calls).toBe(1);
  });

  it('stops at the batch cap and reports a backlog that remains', async () => {
    const { state, purgeOnce } = purgeOf(5000);
    expect(await drainBatches(purgeOnce, { batchSize: 500, maxBatches: 3 })).toEqual({ deleted: 1500, batches: 3, drained: false });
    expect(state.left).toBe(3500);
  });

  it('treats a last full batch as not proven empty: one more call is made while the cap allows it', async () => {
    const { state, purgeOnce } = purgeOf(1000);
    expect(await drainBatches(purgeOnce, { batchSize: 500, maxBatches: 10 })).toEqual({ deleted: 1000, batches: 3, drained: true });
    expect(state.calls).toBe(3);
  });

  it('keeps the batch size and the cap at one call at least', async () => {
    const { purgeOnce } = purgeOf(10);
    expect(await drainBatches(purgeOnce, { batchSize: 0, maxBatches: 0 })).toEqual({ deleted: 1, batches: 1, drained: false });
  });
});
