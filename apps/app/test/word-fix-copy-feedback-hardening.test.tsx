// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression suite for transcript word-fix helpers and useCopyFeedback clipboard hook (#11258).
import { StrictMode, act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changedWord, driftedSegmentIds, tickedAtSameVersion } from '../src/lib/word-fix.ts';
import type { CopyState } from '../src/lib/use-copy-feedback.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

// Install the scoped DOM before importing react-dom/client so React 19 registers listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const { useCopyFeedback } = await import('../src/lib/use-copy-feedback.ts');

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type HookSnapshot = {
  state: CopyState;
  run: (text: string) => void;
  reset: () => void;
};

function Probe({
  copy,
  onSnapshot,
}: {
  copy?: ((text: string) => Promise<boolean>) | undefined;
  onSnapshot: (snap: HookSnapshot) => void;
}) {
  const hook = useCopyFeedback(copy);
  onSnapshot(hook);
  return <span data-testid="copy-state">{hook.state}</span>;
}

describe('useCopyFeedback hardening (#11258)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    try {
      await domHarness.teardownScopedDom();
    } finally {
      vi.useRealTimers();
    }
  });

  function mountHook(options?: { strict?: boolean }) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    let latest!: HookSnapshot;
    const render = async (copy?: (text: string) => Promise<boolean>) => {
      const element = <Probe copy={copy} onSnapshot={(snap) => (latest = snap)} />;
      await act(async () => {
        root.render(options?.strict ? <StrictMode>{element}</StrictMode> : element);
      });
    };
    const unmount = async () => {
      await act(async () => {
        root.unmount();
      });
      domHarness.setMountedRoot(null);
    };
    const flush = async () => {
      await act(async () => {
        for (let i = 0; i < 4; i += 1) await Promise.resolve();
      });
    };
    const advance = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
      });
    };
    const stateText = () => container.querySelector('[data-testid="copy-state"]')?.textContent;
    return {
      render,
      unmount,
      flush,
      advance,
      stateText,
      get current(): HookSnapshot {
        return latest;
      },
    };
  }

  it('keeps run and reset identity stable when inline copy callbacks change and always calls the latest callback', async () => {
    vi.useFakeTimers();
    const h = mountHook();
    const calls: string[] = [];

    await h.render(async (text) => {
      calls.push(`first:${text}`);
      return true;
    });
    const firstRun = h.current.run;
    const firstReset = h.current.reset;

    await h.render(async (text) => {
      calls.push(`second:${text}`);
      return true;
    });
    expect(h.current.run).toBe(firstRun);
    expect(h.current.reset).toBe(firstReset);

    await act(async () => {
      firstRun('hello');
    });
    await h.flush();
    expect(calls).toEqual(['second:hello']);
    expect(h.stateText()).toBe('copied');
    expect(vi.getTimerCount()).toBe(1);

    await h.advance(4000);
    expect(h.stateText()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects empty and non-string text without invoking copy and settles to failed', async () => {
    vi.useFakeTimers();
    const h = mountHook();
    const copy = vi.fn(async () => true);
    await h.render(copy);

    for (const bad of ['', null, undefined, 123, {}]) {
      await act(async () => {
        h.current.run(bad as unknown as string);
      });
      expect(copy).not.toHaveBeenCalled();
      expect(h.stateText()).toBe('failed');
      await h.advance(4000);
      expect(h.stateText()).toBe('idle');
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('handles synchronous throws, rejected promises, and non-thenable returns cleanly with strict ok === true', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const h = mountHook();

      // Synchronous throw
      await h.render(() => {
        throw new Error('clipboard denied synchronously');
      });
      await act(async () => {
        h.current.run('sync-throw');
      });
      expect(h.stateText()).toBe('failed');
      await h.advance(4000);
      expect(h.stateText()).toBe('idle');

      // Rejected promise
      await h.render(() => Promise.reject(new Error('clipboard rejected')));
      await act(async () => {
        h.current.run('async-reject');
      });
      await h.flush();
      expect(h.stateText()).toBe('failed');
      expect(unhandled).toEqual([]);
      await h.advance(4000);
      expect(h.stateText()).toBe('idle');

      // Non-thenable strict true -> copied
      await h.render((() => true) as unknown as (text: string) => Promise<boolean>);
      await act(async () => {
        h.current.run('sync-true');
      });
      await h.flush();
      expect(h.stateText()).toBe('copied');
      await h.advance(4000);
      expect(h.stateText()).toBe('idle');

      // Truthy non-boolean values (sync and async) -> failed
      for (const truthyNotTrue of [1, 'true', {}, [], undefined, null, false]) {
        await h.render((() => truthyNotTrue) as unknown as (text: string) => Promise<boolean>);
        await act(async () => {
          h.current.run('non-strict');
        });
        await h.flush();
        expect(h.stateText()).toBe('failed');
        await h.advance(4000);
        expect(h.stateText()).toBe('idle');

        await h.render((async () => truthyNotTrue) as unknown as (text: string) => Promise<boolean>);
        await act(async () => {
          h.current.run('async-non-strict');
        });
        await h.flush();
        expect(h.stateText()).toBe('failed');
        await h.advance(4000);
        expect(h.stateText()).toBe('idle');
      }

      // Non-function copy callback fails closed without throwing
      await h.render(null as unknown as (text: string) => Promise<boolean>);
      await act(async () => {
        h.current.run('no-fn');
      });
      expect(h.stateText()).toBe('failed');
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ignores late completions after a newer run() or reset() and clears active timers', async () => {
    vi.useFakeTimers();
    const h = mountHook();
    const first = createDeferred<boolean>();
    const second = createDeferred<boolean>();
    let idx = 0;

    await h.render(() => {
      idx += 1;
      return idx === 1 ? first.promise : second.promise;
    });

    // Overlapping runs: second settles false, then first resolves true later -> must stay failed, then idle.
    await act(async () => {
      h.current.run('first');
      h.current.run('second');
    });
    second.resolve(false);
    await h.flush();
    expect(h.stateText()).toBe('failed');

    first.resolve(true);
    await h.flush();
    expect(h.stateText()).toBe('failed');
    expect(vi.getTimerCount()).toBe(1);

    // reset() clears the feedback and timer immediately.
    await act(async () => {
      h.current.reset();
    });
    expect(h.stateText()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);

    // Late completion after reset() is ignored and schedules no timer.
    const third = createDeferred<boolean>();
    await h.render(() => third.promise);
    await act(async () => {
      h.current.run('third');
      h.current.reset();
    });
    third.resolve(true);
    await h.flush();
    expect(h.stateText()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tracks mount lifecycle safely across StrictMode, unmount, late completions, and post-unmount run()/reset()', async () => {
    vi.useFakeTimers();
    const h = mountHook({ strict: true });
    const pending = createDeferred<boolean>();
    const copy = vi.fn(() => pending.promise);
    await h.render(copy);

    // StrictMode double-effect mount leaves mountedRef true so run() works normally.
    const capturedRun = h.current.run;
    const capturedReset = h.current.reset;
    await act(async () => {
      capturedRun('in-flight');
    });
    expect(copy).toHaveBeenCalledTimes(1);

    // Unmount while copy is in flight: late resolution must be ignored and leave 0 timers.
    await h.unmount();
    expect(vi.getTimerCount()).toBe(0);
    pending.resolve(true);
    await h.flush();
    expect(vi.getTimerCount()).toBe(0);

    // Calling run() or reset() after unmount is a complete no-op: no copy call, no timer, no throw.
    expect(() => capturedRun('after-unmount')).not.toThrow();
    expect(() => capturedReset()).not.toThrow();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Unmounting while a feedback timer is active clears timer cleanly.
    const h2 = mountHook();
    await h2.render(async () => true);
    await act(async () => {
      h2.current.run('active-timer');
    });
    await h2.flush();
    expect(h2.stateText()).toBe('copied');
    expect(vi.getTimerCount()).toBe(1);

    await h2.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('changedWord hardening (#11258)', () => {
  it('returns null without throwing on non-string inputs', () => {
    for (const bad of [null, undefined, 42, {}, [], true]) {
      expect(changedWord(bad as unknown as string, 'Crove ra')).toBeNull();
      expect(changedWord('Crôp ra', bad as unknown as string)).toBeNull();
      expect(changedWord(bad as unknown as string, bad as unknown as string)).toBeNull();
    }
  });

  it('caps pathological oversized lines by character length and token count while keeping normal lines working', () => {
    // Character length cap (> 16,384 chars)
    const hugePad = 'a'.repeat(16_400);
    expect(changedWord(`${hugePad} Crôp`, `${hugePad} Crove`)).toBeNull();
    expect(changedWord('Crôp', 'x'.repeat(16_500))).toBeNull();

    // Token count cap (> 2,000 tokens, still under character cap)
    const manyTokens = `${'a '.repeat(2_001)}Crôp`;
    const manyTokensAfter = `${'a '.repeat(2_001)}Crove`;
    expect(changedWord(manyTokens, manyTokensAfter)).toBeNull();

    // Reasonable multi-word Vietnamese line within caps still works
    const normalPrefix = 'họp '.repeat(120);
    expect(changedWord(`${normalPrefix}Crôp hôm nay`, `${normalPrefix}Crove hôm nay`)).toEqual({
      from: 'Crôp',
      to: 'Crove',
    });
  });

  it('strips leading defective combining marks and rejects lone surrogates while keeping valid Unicode and #7630 guards', () => {
    // Leading combining marks stripped after EDGE trim
    expect(changedWord('Crôp ra', '\u0301Crove ra')).toEqual({ from: 'Crôp', to: 'Crove' });
    expect(changedWord('Crôp ra', '"\u0301\u0323Crove" ra')).toEqual({ from: 'Crôp', to: 'Crove' });
    expect(changedWord('Crôp ra', '"\u0301-Crove" ra')).toEqual({ from: 'Crôp', to: 'Crove' });
    expect(changedWord('\u0301Crôp ra', 'Crove ra')).toEqual({ from: 'Crôp', to: 'Crove' });

    // Standalone or punctuation-interleaved combining marks collapse to empty -> null
    expect(changedWord('Crôp ra', '\u0301 ra')).toBeNull();
    expect(changedWord('Crôp ra', '"\u0301\u0323" ra')).toBeNull();
    expect(changedWord('Crôp ra', '"\u0301-\u0302" ra')).toBeNull();
    // Adding only a leading combining mark to the same word is not a word change
    expect(changedWord('Crôp ra', '\u0301Crôp ra')).toBeNull();

    // Valid trailing combining mark on a base letter and NFD Vietnamese remain supported
    expect(changedWord('x ra', 'x\u0301, ra')).toEqual({ from: 'x', to: 'x\u0301' });
    expect(changedWord('Cro\u0302p ra', 'Crove ra')).toEqual({ from: 'Crôp', to: 'Crove' });

    // Lone surrogates rejected anywhere (leading, inner, trailing, reversed pair)
    expect(changedWord('Crôp ra', '\ud800Crove ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Cro\ud800ve ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Crove\udc00 ra')).toBeNull();
    expect(changedWord('\udc00Crôp ra', 'Crove ra')).toBeNull();
    expect(changedWord('Crôp ra', '\udc00\ud800Crove ra')).toBeNull();
    expect(changedWord('Crôp \ud800', 'Crove \ud800')).toBeNull();

    // Valid surrogate pair (emoji) in the line is allowed
    expect(changedWord('Crôp 👍', 'Crove 👍')).toEqual({ from: 'Crôp', to: 'Crove' });

    // #7630 disallowed / invisible chars stay rejected
    expect(changedWord('Crôp ra', 'Cro[v]e ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Cro\u200bve ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Crove\u034f ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Crove\ufe0f ra')).toBeNull();
    expect(changedWord('Crôp ra', '[Crove] ra')).toEqual({ from: 'Crôp', to: 'Crove' });
  });
});

describe('driftedSegmentIds and tickedAtSameVersion hardening (#11258)', () => {
  it('guards null, non-Map, non-array, and malformed segmentId/version inputs without throwing', () => {
    const validSeen = new Map([['a', 'v1']]);
    const validOffered = [{ segmentId: 'a', version: 'v2' }];

    expect(driftedSegmentIds(null as unknown as ReadonlyMap<string, string>, validOffered)).toEqual([]);
    expect(driftedSegmentIds({} as unknown as ReadonlyMap<string, string>, validOffered)).toEqual([]);
    expect(driftedSegmentIds(validSeen, null as unknown as typeof validOffered)).toEqual([]);
    expect(driftedSegmentIds(validSeen, 'not-an-array' as unknown as typeof validOffered)).toEqual([]);

    // Seen map containing only invalid entries behaves as empty (first look)
    expect(driftedSegmentIds(new Map([['', 'v1'], ['   ', 'v1'], ['a', '']]), validOffered)).toEqual([]);

    // Malformed offered entries are ignored
    const mixedOffered = [
      null,
      undefined,
      'bad',
      { segmentId: '', version: 'v1' },
      { segmentId: '   ', version: 'v1' },
      { segmentId: 123, version: 'v1' },
      { segmentId: 'b', version: '' },
      { segmentId: 'b', version: '   ' },
      { segmentId: 'b', version: null },
      { segmentId: 'a', version: 'v2' },
    ] as unknown as typeof validOffered;
    expect(driftedSegmentIds(validSeen, mixedOffered)).toEqual(['a']);

    // A previously seen segmentId whose offered version becomes malformed fails closed as drifted
    const seenCorrupted = [
      { segmentId: 'a', version: '' },
      { segmentId: 'unseen', version: '' },
    ];
    expect(driftedSegmentIds(validSeen, seenCorrupted)).toEqual(['a']);

    // tickedAtSameVersion guards
    expect(tickedAtSameVersion(null as unknown as ReadonlyMap<string, string>, validOffered).size).toBe(0);
    expect(tickedAtSameVersion({} as unknown as ReadonlyMap<string, string>, validOffered).size).toBe(0);
    expect(tickedAtSameVersion(validSeen, null as unknown as typeof validOffered).size).toBe(0);
    expect(tickedAtSameVersion(new Map([['', 'v1'], ['a', ''], ['a', '   ']]), [{ segmentId: '', version: 'v1' }, { segmentId: 'a', version: '' }]).size).toBe(0);
  });

  it('deduplicates drifted segment IDs while preserving first-seen order', () => {
    const seen = new Map([
      ['a', 'v1'],
      ['b', 'v1'],
      ['c', 'v1'],
    ]);
    const offered = [
      { segmentId: 'a', version: 'v2' },
      { segmentId: 'b', version: 'v1' },
      { segmentId: 'a', version: 'v3' },
      { segmentId: 'd', version: 'v1' },
      { segmentId: 'b', version: 'v2' },
      { segmentId: 'd', version: 'v1' },
      { segmentId: 'c', version: 'v1' },
      { segmentId: 'c', version: 'v1' },
    ];
    expect(driftedSegmentIds(seen, offered)).toEqual(['a', 'd', 'b']);
  });

  it('fails closed in tickedAtSameVersion on conflicting duplicate segmentId versions in offered', () => {
    const ticked = new Map([
      ['a', 'v2'],
      ['b', 'v1'],
      ['c', 'v1'],
      ['d', 'v1'],
      ['e', 'v1'],
      ['ok', 'v1'],
    ]);
    const offered = [
      // Conflicting duplicate where last entry matches ticked ('v2'): must NOT last-write-win
      { segmentId: 'a', version: 'v1' },
      { segmentId: 'a', version: 'v2' },
      // Conflicting duplicate where first entry matches ticked ('v1')
      { segmentId: 'b', version: 'v1' },
      { segmentId: 'b', version: 'v2' },
      // 3-entry revert back to 'v1' must remain conflicted (fail closed)
      { segmentId: 'c', version: 'v1' },
      { segmentId: 'c', version: 'v2' },
      { segmentId: 'c', version: 'v1' },
      // Valid followed by empty/malformed version for same segmentId must fail closed
      { segmentId: 'd', version: 'v1' },
      { segmentId: 'd', version: '' },
      // Empty/malformed followed by valid version for same segmentId must fail closed
      { segmentId: 'e', version: '' },
      { segmentId: 'e', version: 'v1' },
      // Non-conflicting identical duplicates remain kept
      { segmentId: 'ok', version: 'v1' },
      { segmentId: 'ok', version: 'v1' },
    ];

    expect([...tickedAtSameVersion(ticked, offered)]).toEqual([['ok', 'v1']]);
  });
});
