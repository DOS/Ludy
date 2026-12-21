// SPDX-License-Identifier: AGPL-3.0-only
// Cross-meeting Shift-range anchor isolation and failure/stale-callback guards for useLineMarks (#9993).
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  addCalls: [] as Array<{ meetingId: string; startSeconds: number; endSeconds: number }>,
  removeCalls: [] as Array<{ meetingId: string; highlightId: string }>,
  addHandler: null as ((input: { meetingId: string; startSeconds: number; endSeconds: number }) => Promise<unknown>) | null,
  removeHandler: null as ((input: { meetingId: string; highlightId: string }) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            const key = meetingId ? [...path, meetingId] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                return cached !== undefined ? Promise.resolve(cached) : Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const key = path.join('.');
            if (key === 'meetings.highlight.add') {
              const payload = input as { meetingId: string; startSeconds: number; endSeconds: number };
              state.addCalls.push(payload);
              if (state.addHandler) return state.addHandler(payload);
              return { id: `h-${state.addCalls.length}` };
            }
            if (key === 'meetings.highlight.remove') {
              const payload = input as { meetingId: string; highlightId: string };
              state.removeCalls.push(payload);
              if (state.removeHandler) return state.removeHandler(payload);
              return {};
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: state.client, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MarkError, useLineMarks } = await import('../src/components/meeting-line-marks.tsx');

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function LineMarksHarness({
  meetingId,
  onState,
}: {
  meetingId: string;
  onState: (marks: ReturnType<typeof useLineMarks>) => void;
}) {
  const marks = useLineMarks(meetingId);
  onState(marks);
  return (
    <div>
      <span data-testid="marks-busy">{String(marks.busy)}</span>
      <MarkError error={marks.error} />
    </div>
  );
}

describe('useLineMarks cross-meeting isolation and error/anchor guards (#9993)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.addCalls.length = 0;
    state.removeCalls.length = 0;
    state.addHandler = null;
    state.removeHandler = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    state.client.clear();
  });

  function seedHighlights(
    meetingId: string,
    highlights: Array<{ id: string; startSeconds: number; endSeconds: number; mine: boolean; markedBy: string | null }> = [],
  ) {
    state.client.setQueryData(['meetings', 'highlight', 'list', meetingId], { meetingId, highlights });
  }

  it('resets the Shift-range anchor when switching meetings so Shift-click in Meeting B marks a single line', async () => {
    seedHighlights('m1');
    seedHighlights('m2');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let latest!: ReturnType<typeof useLineMarks>;
    const renderMarks = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <LineMarksHarness meetingId={meetingId} onState={(m) => (latest = m)} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMarks('m1');

    // Click line at 10s in Meeting A -> single-line mark and anchor advances to 10s on success.
    await act(async () => {
      latest.click(10, false);
      await flushMicrotasks();
    });
    expect(state.addCalls).toEqual([{ meetingId: 'm1', startSeconds: 10, endSeconds: 10 }]);

    // Shift-click at 20s in the SAME meeting creates the 10..20 range.
    await act(async () => {
      latest.click(20, true);
      await flushMicrotasks();
    });
    expect(state.addCalls[1]).toEqual({ meetingId: 'm1', startSeconds: 10, endSeconds: 20 });

    // Switch to Meeting B and Shift-click line at 30s -> must create a single-line mark at 30s (not 10..30 or 20..30).
    await renderMarks('m2');
    await act(async () => {
      latest.click(30, true);
      await flushMicrotasks();
    });
    expect(state.addCalls[2]).toEqual({ meetingId: 'm2', startSeconds: 30, endSeconds: 30 });
  });

  it('does not advance the Shift-range anchor when highlight.add fails with HIGHLIGHT_LIMIT or HIGHLIGHT_NOT_ANCHORED', async () => {
    seedHighlights('m1');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let latest!: ReturnType<typeof useLineMarks>;
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" messages={catalog('en')}>
            <LineMarksHarness meetingId="m1" onState={(m) => (latest = m)} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // First click at 10s fails with HIGHLIGHT_LIMIT -> anchor remains null and refusal message renders.
    state.addHandler = async () => Promise.reject({ code: 'HIGHLIGHT_LIMIT' });
    await act(async () => {
      latest.click(10, false);
      await flushMicrotasks();
    });
    expect(latest.error).toEqual({ code: 'HIGHLIGHT_LIMIT' });
    expect(container.textContent).toContain(en.meetings.highlights.errors.HIGHLIGHT_LIMIT);

    // Subsequent Shift-click at 30s succeeds as a single-line mark at 30s (not 10..30).
    state.addHandler = null;
    await act(async () => {
      latest.click(30, true);
      await flushMicrotasks();
    });
    expect(state.addCalls[1]).toEqual({ meetingId: 'm1', startSeconds: 30, endSeconds: 30 });
    expect(latest.error).toBeNull();

    // Now anchor is 30s; a failed click at 50s (HIGHLIGHT_NOT_ANCHORED) must keep anchor at 30s.
    state.addHandler = async () => Promise.reject({ code: 'HIGHLIGHT_NOT_ANCHORED' });
    await act(async () => {
      latest.click(50, false);
      await flushMicrotasks();
    });
    expect(latest.error).toEqual({ code: 'HIGHLIGHT_NOT_ANCHORED' });

    state.addHandler = null;
    await act(async () => {
      latest.click(60, true);
      await flushMicrotasks();
    });
    expect(state.addCalls[3]).toEqual({ meetingId: 'm1', startSeconds: 30, endSeconds: 60 });
  });

  it('clears stale errors across meetings and ignores late rejections or resolutions from Meeting A after switching to Meeting B', async () => {
    seedHighlights('m1', [{ id: 'h-own', startSeconds: 15, endSeconds: 15, mine: true, markedBy: null }]);
    seedHighlights('m2');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let latest!: ReturnType<typeof useLineMarks>;
    const renderMarks = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')}>
              <LineMarksHarness meetingId={meetingId} onState={(m) => (latest = m)} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMarks('m1');

    // Pending highlight.add rejection from Meeting A must not set error on Meeting B.
    const deferredRejectAdd = createDeferred<unknown>();
    state.addHandler = () => deferredRejectAdd.promise;
    await act(async () => {
      latest.click(10, false);
    });
    expect(latest.busy).toBe(true);

    await renderMarks('m2');
    expect(latest.busy).toBe(false);
    expect(latest.error).toBeNull();

    await act(async () => {
      deferredRejectAdd.reject({ code: 'HIGHLIGHT_LIMIT' });
      await flushMicrotasks();
    });
    expect(latest.error).toBeNull();
    expect(container.textContent).not.toContain(en.meetings.highlights.errors.HIGHLIGHT_LIMIT);

    // Pending highlight.add resolution from Meeting A must not advance Meeting B's Shift anchor.
    await renderMarks('m1');
    const deferredResolveAdd = createDeferred<unknown>();
    state.addHandler = () => deferredResolveAdd.promise;
    await act(async () => {
      latest.click(10, false);
    });

    await renderMarks('m2');
    await act(async () => {
      deferredResolveAdd.resolve({ id: 'h-stale' });
      await flushMicrotasks();
    });

    state.addHandler = null;
    await act(async () => {
      latest.click(40, true);
      await flushMicrotasks();
    });
    expect(state.addCalls.at(-1)).toEqual({ meetingId: 'm2', startSeconds: 40, endSeconds: 40 });

    // Pending highlight.remove rejection from Meeting A must not set error on Meeting B.
    await renderMarks('m1');
    const deferredRejectRemove = createDeferred<unknown>();
    state.removeHandler = () => deferredRejectRemove.promise;
    await act(async () => {
      latest.click(15, false);
    });
    expect(state.removeCalls).toEqual([{ meetingId: 'm1', highlightId: 'h-own' }]);

    await renderMarks('m2');
    await act(async () => {
      deferredRejectRemove.reject({ code: 'HIGHLIGHT_LIMIT' });
      await flushMicrotasks();
    });
    expect(latest.error).toBeNull();
  });
});
