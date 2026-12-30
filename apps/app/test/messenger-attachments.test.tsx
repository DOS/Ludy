// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Messenger thumbnail concurrency queue (#13802 Slice 2).
import { describe, expect, it } from 'vitest';
import { runWithThumbConcurrency } from '../src/components/messenger/message-attachments.tsx';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('runWithThumbConcurrency', () => {
  it('drains past cancelled waiters so a live waiter never stalls', async () => {
    const active: Array<ReturnType<typeof deferred<string>>> = [];
    const activePromises: Array<Promise<string | null>> = [];

    for (let i = 0; i < 6; i += 1) {
      const d = deferred<string>();
      active.push(d);
      activePromises.push(
        runWithThumbConcurrency(
          () => d.promise,
          () => false,
        ),
      );
    }

    const cancelledPromises: Array<Promise<string | null>> = [];
    for (let i = 0; i < 6; i += 1) {
      cancelledPromises.push(
        runWithThumbConcurrency(
          async () => {
            throw new Error('cancelled waiter must never run');
          },
          () => true,
        ),
      );
    }

    let liveRan = false;
    const livePromise = runWithThumbConcurrency(
      async () => {
        liveRan = true;
        return 'live-ok';
      },
      () => false,
    );

    // Completing just one active fetch should immediately drain past all 6 cancelled waiters and run the live one.
    active[0]!.resolve('done-0');
    expect(await activePromises[0]).toBe('done-0');
    expect(await Promise.all(cancelledPromises)).toEqual([null, null, null, null, null, null]);
    expect(await livePromise).toBe('live-ok');
    expect(liveRan).toBe(true);

    for (let i = 1; i < 6; i += 1) {
      active[i]!.resolve(`done-${i}`);
    }
    expect(await Promise.all(activePromises.slice(1))).toEqual([
      'done-1',
      'done-2',
      'done-3',
      'done-4',
      'done-5',
    ]);
  });
});
