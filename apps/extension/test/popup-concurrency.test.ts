// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for popup concurrency guards (#4454): overlapping render() passes
// must never spawn timers on superseded/unmounted views or clobber a newer pass's timer,
// and pending copyNotice() calls must drop stale results across language toggles or renders.
import { describe, expect, it } from 'vitest';
import { createActiveTabTracker, createPopupConcurrency, type ActiveTabPermissionApi } from '../src/popup-guards.ts';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('popup concurrency guards (#4454)', () => {
  it('defers onMount timers until post-commit and never runs them for superseded or rejected renders', async () => {
    const guards = createPopupConcurrency();
    const events: string[] = [];
    let activeTimers = 0;
    let tickerId = 0;
    let currentTimer: number | null = null;

    const clearTicker = () => {
      if (currentTimer !== null) {
        activeTimers -= 1;
        currentTimer = null;
      }
    };

    const gate1 = deferred<void>();
    const gate2 = deferred<void>();

    const render1 = guards.runRender(clearTicker, async (pass) => {
      await gate1.promise;
      // Even if render1 reaches meetingsView after render2 starts and queues a timer callback,
      // runRender must discard both the DOM commit and the mount callback.
      pass.onMount.push(() => {
        clearTicker();
        tickerId += 1;
        activeTimers += 1;
        currentTimer = tickerId;
        events.push(`mount:1:${tickerId}`);
      });
      return () => events.push('commit:1');
    });

    const render2 = guards.runRender(clearTicker, async (pass) => {
      await gate2.promise;
      pass.onMount.push(() => {
        clearTicker();
        tickerId += 1;
        activeTimers += 1;
        currentTimer = tickerId;
        events.push(`mount:2:${tickerId}`);
      });
      return () => events.push('commit:2');
    });

    gate2.resolve();
    expect(await render2).toBe(true);
    expect(events).toEqual(['commit:2', 'mount:2:1']);
    expect(activeTimers).toBe(1);
    expect(currentTimer).toBe(1);

    gate1.resolve();
    expect(await render1).toBe(false);
    expect(events).toEqual(['commit:2', 'mount:2:1']);
    expect(activeTimers).toBe(1);
    expect(currentTimer).toBe(1);

    // A failing render stops the previous timer on entry and never fires any queued mount hook.
    await expect(
      guards.runRender(clearTicker, async (pass) => {
        pass.onMount.push(() => {
          activeTimers += 1;
          events.push('mount:3');
        });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(activeTimers).toBe(0);
    expect(currentTimer).toBeNull();
    expect(events).toEqual(['commit:2', 'mount:2:1']);
  });

  it('drops stale copyNotice results across toggleNoticeLanguage and overlapping render passes', async () => {
    const guards = createPopupConcurrency();
    const applied: Array<{ copied: boolean }> = [];

    // 1. Happy path: completes without intervening toggle or render.
    const ok = await guards.runNoticeCopy(
      async () => undefined,
      (copied) => applied.push({ copied }),
    );
    expect(ok).toBe(true);
    expect(applied).toEqual([{ copied: true }]);

    // 2. Clipboard write resolves after toggleNoticeLanguage() invalidated noticeOpSeq.
    const slowCopy = deferred<void>();
    const pendingToggle = guards.runNoticeCopy(
      () => slowCopy.promise,
      (copied) => applied.push({ copied }),
    );
    guards.invalidateNoticeOp();
    slowCopy.resolve();
    expect(await pendingToggle).toBe(false);
    expect(applied).toEqual([{ copied: true }]);

    // 3. Clipboard write rejects after an overlapping render bumped renderSeq.
    const failingCopy = deferred<void>();
    const pendingRender = guards.runNoticeCopy(
      () => failingCopy.promise,
      (copied) => applied.push({ copied }),
    );
    await guards.runRender(
      () => undefined,
      async () => () => undefined,
    );
    failingCopy.reject(new Error('denied'));
    expect(await pendingRender).toBe(false);
    expect(applied).toEqual([{ copied: true }]);

    // 4. Uninterrupted failed copy reports copied=false.
    const cleanFail = await guards.runNoticeCopy(
      async () => {
        throw new Error('denied');
      },
      (copied) => applied.push({ copied }),
    );
    expect(cleanFail).toBe(true);
    expect(applied).toEqual([{ copied: true }, { copied: false }]);
  });

  it('cancels remaining onMount hooks when commit() or an early onMount triggers a re-entrant runRender (#10262)', async () => {
    const guards = createPopupConcurrency();
    const events: string[] = [];
    let activeTimers = 0;
    let currentTimer: number | null = null;
    let nextTimerId = 0;

    const clearTicker = () => {
      if (currentTimer !== null) {
        activeTimers -= 1;
        currentTimer = null;
      }
    };
    const startTimer = (label: string) => {
      clearTicker();
      nextTimerId += 1;
      activeTimers += 1;
      currentTimer = nextTimerId;
      events.push(`timer:${label}:${nextTimerId}`);
    };

    // Case 1: commit() synchronously triggers render2; render1's onMount must not run.
    let render2Promise: Promise<boolean> | null = null;
    const render2Gate = deferred<void>();
    const render1 = await guards.runRender(clearTicker, async (pass) => {
      pass.onMount.push(() => {
        startTimer('r1-should-not-run');
      });
      return () => {
        events.push('commit:1');
        render2Promise = guards.runRender(clearTicker, async (pass2) => {
          await render2Gate.promise;
          pass2.onMount.push(() => startTimer('r2'));
          return () => events.push('commit:2');
        });
      };
    });
    expect(render1).toBe(false);
    expect(events).toEqual(['commit:1']);
    expect(activeTimers).toBe(0);

    render2Gate.resolve();
    expect(await render2Promise).toBe(true);
    expect(events).toEqual(['commit:1', 'commit:2', 'timer:r2:1']);
    expect(activeTimers).toBe(1);

    // Case 2: onMount[0] synchronously triggers render4; onMount[1] must not run.
    let render4Promise: Promise<boolean> | null = null;
    const render4Gate = deferred<void>();
    const render3 = await guards.runRender(clearTicker, async (pass) => {
      pass.onMount.push(() => {
        startTimer('r3-first');
        render4Promise = guards.runRender(clearTicker, async (pass4) => {
          await render4Gate.promise;
          pass4.onMount.push(() => startTimer('r4'));
          return () => events.push('commit:4');
        });
      });
      pass.onMount.push(() => {
        startTimer('r3-second-should-not-run');
      });
      return () => events.push('commit:3');
    });
    expect(render3).toBe(false);
    expect(activeTimers).toBe(0);
    expect(events).toEqual(['commit:1', 'commit:2', 'timer:r2:1', 'commit:3', 'timer:r3-first:2']);

    render4Gate.resolve();
    expect(await render4Promise).toBe(true);
    expect(activeTimers).toBe(1);
    expect(events).toEqual([
      'commit:1',
      'commit:2',
      'timer:r2:1',
      'commit:3',
      'timer:r3-first:2',
      'commit:4',
      'timer:r4:3',
    ]);
  });

  it('cleans up partially started timers when commit() or a later onMount hook throws (#10262)', async () => {
    const guards = createPopupConcurrency();
    let activeTimers = 0;
    let clearCalls = 0;

    const clearTicker = () => {
      clearCalls += 1;
      activeTimers = 0;
    };

    // Case 1: onMount[1] throws after onMount[0] started a timer -> clears active timer and rethrows.
    await expect(
      guards.runRender(clearTicker, async (pass) => {
        pass.onMount.push(() => {
          activeTimers += 1;
        });
        pass.onMount.push(() => {
          throw new Error('mount-boom');
        });
        return () => undefined;
      }),
    ).rejects.toThrow('mount-boom');
    expect(activeTimers).toBe(0);
    expect(clearCalls).toBe(2);

    // Case 2: commit() throws -> clears active timer if still current and skips onMount.
    let onMountRan = false;
    await expect(
      guards.runRender(clearTicker, async (pass) => {
        pass.onMount.push(() => {
          onMountRan = true;
        });
        return () => {
          activeTimers += 1;
          throw new Error('commit-boom');
        };
      }),
    ).rejects.toThrow('commit-boom');
    expect(onMountRan).toBe(false);
    expect(activeTimers).toBe(0);

    // Case 3: onMount[0] starts a newer render that succeeds before throwing -> superseded catch must not clear newer timer.
    const clearCallsBefore = clearCalls;
    let newerRender: Promise<boolean> | null = null;
    await expect(
      guards.runRender(clearTicker, async (pass) => {
        pass.onMount.push(() => {
          activeTimers += 1;
          newerRender = guards.runRender(clearTicker, async (pass2) => {
            pass2.onMount.push(() => {
              activeTimers += 1;
            });
            return () => undefined;
          });
          throw new Error('superseded-boom');
        });
        return () => undefined;
      }),
    ).rejects.toThrow('superseded-boom');
    // 1 clear on outer entry + 1 clear on newerRender entry, 0 extra clears from the superseded catch.
    expect(clearCalls).toBe(clearCallsBefore + 2);
    expect(await newerRender).toBe(true);
    expect(activeTimers).toBe(1);
  });

  it('drops runNoticeCopy started from the old DOM while a new render build() is in flight once commit() runs (#10262)', async () => {
    const guards = createPopupConcurrency();
    const applied: Array<{ label: string; copied: boolean }> = [];

    // Initial render commits old DOM.
    await guards.runRender(
      () => undefined,
      async () => () => undefined,
    );

    // Next render starts (bumping renderSeq) and pauses inside build().
    const buildGate = deferred<void>();
    const nextRender = guards.runRender(
      () => undefined,
      async () => {
        await buildGate.promise;
        return () => undefined;
      },
    );

    // User clicks Copy on the still-visible old DOM while build() is awaiting.
    const oldDomCopy = deferred<void>();
    const pendingOldCopy = guards.runNoticeCopy(
      () => oldDomCopy.promise,
      (copied) => applied.push({ label: 'old-resolve', copied }),
    );

    // New DOM commits while oldDomCopy is still in flight.
    buildGate.resolve();
    expect(await nextRender).toBe(true);

    // Resolving oldDomCopy after commit must be dropped so it cannot mutate the new DOM.
    oldDomCopy.resolve();
    expect(await pendingOldCopy).toBe(false);
    expect(applied).toEqual([]);

    // Same race when the stale clipboard write rejects after commit.
    const buildGate2 = deferred<void>();
    const nextRender2 = guards.runRender(
      () => undefined,
      async () => {
        await buildGate2.promise;
        return () => undefined;
      },
    );
    const oldDomReject = deferred<void>();
    const pendingOldReject = guards.runNoticeCopy(
      () => oldDomReject.promise,
      (copied) => applied.push({ label: 'old-reject', copied }),
    );
    buildGate2.resolve();
    expect(await nextRender2).toBe(true);
    oldDomReject.reject(new Error('denied'));
    expect(await pendingOldReject).toBe(false);
    expect(applied).toEqual([]);

    // Copy started on the newly committed DOM succeeds normally.
    const freshCopy = await guards.runNoticeCopy(
      async () => undefined,
      (copied) => applied.push({ label: 'fresh', copied }),
    );
    expect(freshCopy).toBe(true);
    expect(applied).toEqual([{ label: 'fresh', copied: true }]);
  });
});

describe('createActiveTabTracker epoch & fail-closed guards (#10262)', () => {
  it('discards stale onPermissionsRemoved contains() resolutions across concurrent grants and captures', async () => {
    // 1. Concurrent onMeetingsEnabled(true) wins over stale onPermissionsRemoved false resolution.
    {
      const tracker = createActiveTabTracker();
      const gate = deferred<boolean>();
      const removal = tracker.onPermissionsRemoved(['activeTab'], {
        contains: () => gate.promise,
      });
      tracker.onMeetingsEnabled(true);
      expect(tracker.isJustGranted()).toBe(true);

      gate.resolve(false);
      await removal;
      expect(tracker.isJustGranted()).toBe(true);
    }

    // 2. Concurrent onWebClipperToggled(true, true) wins over stale onPermissionsRemoved false resolution.
    {
      const tracker = createActiveTabTracker();
      const gate = deferred<boolean>();
      const removal = tracker.onPermissionsRemoved(['activeTab'], {
        contains: () => gate.promise,
      });
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);

      gate.resolve(false);
      await removal;
      expect(tracker.isJustGranted()).toBe(true);
    }

    // 3. Concurrent onCaptureSucceeded() wins over stale onPermissionsRemoved false resolution.
    {
      const tracker = createActiveTabTracker();
      const gate = deferred<boolean>();
      const removal = tracker.onPermissionsRemoved(['activeTab'], {
        contains: () => gate.promise,
      });
      tracker.onCaptureSucceeded();
      expect(tracker.isJustGranted()).toBe(false);

      gate.resolve(false);
      await removal;
      // activatedForPopup stayed true, so enabling Web Clipper needs no reopen.
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);
    }

    // 4. Denied/off onWebClipperToggled during in-flight onPermissionsRemoved must not drop revocation (fail closed).
    for (const [enable, granted] of [
      [false, false],
      [true, false],
    ] as const) {
      const tracker = createActiveTabTracker();
      await tracker.captureBaseline({ contains: async () => true });
      const gate = deferred<boolean>();
      const removal = tracker.onPermissionsRemoved(['activeTab'], {
        contains: () => gate.promise,
      });
      expect(tracker.onWebClipperToggled(enable, granted)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);

      gate.resolve(false);
      await removal;
      // Revocation took effect: re-enabling Web Clipper must now require reopen.
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);
    }
  });

  it('discards stale captureBaseline resolutions across onPermissionsRemoved and concurrent grants', async () => {
    // 1. Pre-removal captureBaseline resolving true after onPermissionsRemoved(false) must not mark activated.
    {
      const tracker = createActiveTabTracker();
      const baselineGate = deferred<boolean>();
      const baseline = tracker.captureBaseline({
        contains: () => baselineGate.promise,
      });

      await tracker.onPermissionsRemoved(['activeTab'], {
        contains: async () => false,
      });

      baselineGate.resolve(true);
      await baseline;
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);
    }

    // 2. If captureBaseline is invalidated by an intervening onPermissionsRemoved(true), a later captureBaseline re-queries cleanly.
    {
      const tracker = createActiveTabTracker();
      const staleBaselineGate = deferred<boolean>();
      let calls = 0;
      const staleBaseline = tracker.captureBaseline({
        contains: () => {
          calls += 1;
          return staleBaselineGate.promise;
        },
      });

      await tracker.onPermissionsRemoved(['activeTab'], {
        contains: async () => true,
      });

      await tracker.captureBaseline({
        contains: async () => {
          calls += 1;
          return true;
        },
      });
      staleBaselineGate.resolve(false);
      await staleBaseline;

      expect(calls).toBe(2);
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);
    }
  });

  it('fails closed on nullish or sync-throwing permissions.contains and malformed removed payloads', async () => {
    // 1. Nullish / missing contains in captureBaseline fails closed without throwing.
    {
      const tracker = createActiveTabTracker();
      await expect(tracker.captureBaseline(null)).resolves.toBeUndefined();
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);
    }
    {
      const tracker = createActiveTabTracker();
      await expect(tracker.captureBaseline({})).resolves.toBeUndefined();
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
    }

    // 2. Sync-throwing permissions.contains in captureBaseline and onPermissionsRemoved fails closed cleanly.
    {
      const syncThrowApi: ActiveTabPermissionApi = {
        contains: () => {
          throw new Error('sync contains failure');
        },
      };
      const tracker = createActiveTabTracker();
      await expect(tracker.captureBaseline(syncThrowApi)).resolves.toBeUndefined();
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);

      await expect(tracker.onPermissionsRemoved(['activeTab'], syncThrowApi)).resolves.toBeUndefined();
      expect(tracker.isJustGranted()).toBe(false);
    }

    // 3. Malformed / non-array removed payloads never throw and fail closed when contains cannot confirm activeTab.
    {
      const tracker = createActiveTabTracker();
      await tracker.captureBaseline({ contains: async () => true });
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);

      const malformedPayloads = [
        null,
        undefined,
        'activeTab',
        42,
        {},
        { permissions: 'activeTab' },
        { permissions: 123 },
      ];
      for (const payload of malformedPayloads) {
        // When permissions confirms activeTab is still held, state stays intact and no error is thrown.
        await expect(
          tracker.onPermissionsRemoved(payload as never, { contains: async () => true }),
        ).resolves.toBeUndefined();
      }
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);

      // When permissions is nullish/throwing/false on a malformed payload, fail closed.
      await expect(
        tracker.onPermissionsRemoved({ permissions: 'activeTab' } as never, null),
      ).resolves.toBeUndefined();
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.isJustGranted()).toBe(true);

      // Compatibility invariant: toggling off or denied returns false and clears justGranted.
      expect(tracker.onWebClipperToggled(false, false)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
      expect(tracker.onWebClipperToggled(true, false)).toBe(false);
      expect(tracker.isJustGranted()).toBe(false);
    }

    // 4. Chrome-style { permissions: string[] } object payload is also handled accurately.
    {
      let containsCalls = 0;
      const tracker = createActiveTabTracker();
      await tracker.captureBaseline({ contains: async () => true });

      await tracker.onPermissionsRemoved(
        { permissions: ['scripting'] },
        {
          contains: async () => {
            containsCalls += 1;
            return false;
          },
        },
      );
      expect(containsCalls).toBe(0);
      expect(tracker.onWebClipperToggled(true, true)).toBe(false);

      await tracker.onPermissionsRemoved(
        { permissions: ['activeTab'] },
        {
          contains: async () => {
            containsCalls += 1;
            return false;
          },
        },
      );
      expect(containsCalls).toBe(1);
      expect(tracker.onWebClipperToggled(true, true)).toBe(true);
    }
  });
});
