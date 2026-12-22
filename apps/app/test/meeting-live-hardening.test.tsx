// SPDX-License-Identifier: AGPL-3.0-only
// The live pane (#11504): one org's or meeting's late answers never reach another, start, stop and join exclude each other from the click itself, a throwing clipboard
// reads as a failed copy, malformed numbers never reach the cursor or the screen, and a live line cannot show in another order than it was said.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveLine, LiveStatus } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Input = { meetingId: string; afterSeq?: number };
const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  org: 'org-a' as string | null,
  calls: [] as Array<{ route: string; input: { meetingId: string; afterSeq?: number } }>,
  handlers: {} as Record<string, (input: { meetingId: string; afterSeq?: number }) => Promise<unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (opts?: { input?: Input }) => ({ queryKey: opts?.input ? [...path, opts.input] : path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return (opts?: { input?: Input }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        if (prop === 'call') {
          return async (input: Input) => {
            const route = path.join('.');
            state.calls.push({ route, input });
            return (await state.handlers[route]?.(input)) ?? {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: String,
    getCurrentOrg: () => state.org,
    assembleLivePieces: async (meetingId: string) => {
      state.calls.push({ route: 'assemble', input: { meetingId } });
      return state.handlers.assemble?.({ meetingId });
    },
  };
});

const harness = createScopedDomHarness();
harness.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await harness.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { LIVE_POLL_MS, MeetingLive, liveGaps, liveLineText, mergeLiveLines } = await import('../src/components/meeting-live.tsx');

const NO_PIECES: LiveStatus['assemble'] = { available: false, reason: 'no_pieces', pieces: 0, missing: [] };
const PIECES: LiveStatus['assemble'] = { available: true, reason: null, pieces: 4, missing: [] };
const status = (over: Partial<LiveStatus> = {}): LiveStatus => ({
  meetingId: 'm1',
  optedIn: true,
  enabled: true,
  state: 'running',
  runId: 'r1',
  errorCode: null,
  lines: [],
  notesUpdatedAt: null,
  assemble: NO_PIECES,
  ...over,
});
const line = (seq: number, text = `line ${seq}`, over: Partial<LiveLine> = {}): LiveLine => ({ id: `l${seq}`, seq, startSeconds: seq * 10, endSeconds: seq * 10 + 10, text, ...over });

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
const byId = (container: FakeDomNode, id: string) => container.querySelector(`[data-testid="${id}"]`);
const callsOf = (route: string) => state.calls.filter((c) => c.route === route).map((c) => c.input);

function click(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function mount() {
  const body = harness.installScopedDom();
  setActiveLocale('vi');
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  harness.setMountedRoot(root);
  const render = (meetingId: string) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <I18nProvider>
            <MeetingLive meetingId={meetingId} liveNotes={true} isRecorder={true} />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await flush();
    });
  return { container, render };
}

const run = (fn: () => void) =>
  act(async () => {
    fn();
    await flush();
  });
const tickClock = (ms: number) => run(() => void vi.advanceTimersByTime(ms));

afterEach(async () => {
  await harness.teardownScopedDom();
  state.client.clear();
  state.org = 'org-a';
  state.calls = [];
  state.handlers = {};
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('one org and one meeting per pane', () => {
  it('starts over when the org changes under the same meeting, and drops the old answer', async () => {
    vi.useFakeTimers();
    const late = deferred();
    state.handlers['meetings.liveStatus'] = async () => status({ lines: [line(0, state.org === 'org-a' ? 'from A' : 'from B')] });
    state.handlers['meetings.liveStop'] = () => (state.org === 'org-a' ? late.promise : Promise.resolve({}));
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    expect(container.textContent).toContain('from A');
    await run(() => click(byId(container, 'live-stop')));
    expect(callsOf('meetings.liveStop')).toHaveLength(1);

    state.client.clear();
    state.org = 'org-b';
    await render('m1');
    await tickClock(1);
    expect(container.textContent).toContain('from B');
    expect(container.textContent).not.toContain('from A');
    // The new pane asks from the start, not after the line the old org had reached.
    expect(callsOf('meetings.liveStatus').at(-1)).toEqual({ meetingId: 'm1' });
    expect(byId(container, 'live-stop')?.disabled).toBe(false);

    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    await run(() => late.resolve({}));
    expect(invalidate).not.toHaveBeenCalled();
    await run(() => click(byId(container, 'live-stop')));
    expect(callsOf('meetings.liveStop')).toHaveLength(2);
  });

  it('does not show a late error of the old org, nor call for a pane whose org is gone', async () => {
    vi.useFakeTimers();
    const late = deferred();
    state.handlers['meetings.liveStatus'] = async () => status();
    state.handlers['meetings.liveNotes'] = () => late.promise;
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    await run(() => click(byId(container, 'live-notes-now')));

    // The org changed and the pane has not rendered again yet.
    state.org = 'org-b';
    await run(() => late.reject(new Error('late failure')));
    expect(container.textContent).not.toContain('late failure');
    await run(() => click(byId(container, 'live-stop')));
    await tickClock(LIVE_POLL_MS);
    expect(callsOf('meetings.liveStop')).toHaveLength(0);
    expect(callsOf('meetings.liveTick')).toHaveLength(0);
  });

  it('leaves the lock and the errors of the next meeting alone, and starts its timer over', async () => {
    vi.useFakeTimers();
    const first = deferred();
    const second = deferred();
    state.handlers['meetings.liveStatus'] = async ({ meetingId }) => status({ meetingId });
    state.handlers['meetings.liveStop'] = ({ meetingId }) => (meetingId === 'm1' ? first.promise : second.promise);
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    await run(() => click(byId(container, 'live-stop')));
    await tickClock(LIVE_POLL_MS - 2_000);

    await render('m2');
    await tickClock(1);
    await run(() => click(byId(container, 'live-stop')));
    await run(() => first.reject(new Error('m1 failed')));
    expect(container.textContent).not.toContain('m1 failed');
    expect(byId(container, 'live-stop')?.disabled).toBe(true);
    await run(() => click(byId(container, 'live-stop')));
    expect(callsOf('meetings.liveStop')).toEqual([{ meetingId: 'm1' }, { meetingId: 'm2' }]);

    // Two seconds were left on the old meeting's timer: the new one waits its own full period.
    await tickClock(3_000);
    expect(callsOf('meetings.liveTick')).toEqual([]);
    await tickClock(LIVE_POLL_MS);
    expect(callsOf('meetings.liveTick')).toEqual([{ meetingId: 'm2' }]);
  });

  it('still refreshes the old meeting when its join ends after the page moved on in the same org', async () => {
    vi.useFakeTimers();
    const joining = deferred();
    state.handlers['meetings.liveStatus'] = async ({ meetingId }) => status({ meetingId, state: 'stopped', assemble: PIECES });
    state.handlers.assemble = () => joining.promise;
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    await run(() => click(byId(container, 'live-assemble-button')));
    await render('m2');
    await tickClock(1);
    const invalidate = vi.spyOn(state.client, 'invalidateQueries');
    await run(() => joining.resolve({ meetingId: 'm1', fileId: 'f1', pieces: 4, missing: [], lengthSeconds: 60 }));
    expect(invalidate.mock.calls.map((c) => c[0]?.queryKey)).toEqual([['meetings', 'liveStatus', { meetingId: 'm1' }], ['meetings', 'get', { meetingId: 'm1' }], ['meetings', 'list']]);
    // The next meeting still offers its own join.
    expect(byId(container, 'live-assemble-button')?.disabled).toBe(false);
  });
});

describe('locks and the clipboard', () => {
  it('sends one request for start, stop and join clicked before the next render', async () => {
    vi.useFakeTimers();
    const pending = deferred();
    state.handlers['meetings.liveStatus'] = async () => status({ assemble: PIECES });
    state.handlers['meetings.liveStop'] = () => pending.promise;
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    await run(() => {
      click(byId(container, 'live-stop'));
      click(byId(container, 'live-stop'));
      click(byId(container, 'live-assemble-button'));
      click(byId(container, 'live-notes-now'));
    });
    expect(callsOf('meetings.liveStop')).toHaveLength(1);
    expect(callsOf('assemble')).toHaveLength(0);
    expect(callsOf('meetings.liveNotes')).toHaveLength(0);
    expect(byId(container, 'live-assemble-button')?.disabled).toBe(true);
    await run(() => pending.resolve({}));
    expect(byId(container, 'live-assemble-button')?.disabled).toBe(false);
  });

  it('holds start back while the pieces are joined, and frees it when the join fails', async () => {
    vi.useFakeTimers();
    const joining = deferred();
    state.handlers['meetings.liveStatus'] = async () => status({ state: 'stopped', assemble: PIECES });
    state.handlers.assemble = () => joining.promise;
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    await run(() => {
      click(byId(container, 'live-assemble-button'));
      click(byId(container, 'live-start'));
    });
    expect(callsOf('assemble')).toHaveLength(1);
    expect(callsOf('meetings.liveStart')).toHaveLength(0);
    await run(() => joining.reject(new Error('join failed')));
    expect(container.textContent).toContain('join failed');
    await run(() => click(byId(container, 'live-start')));
    expect(callsOf('meetings.liveStart')).toHaveLength(1);
  });

  it('reads the status once for two clicks on Retry, and can be retried again', async () => {
    vi.useFakeTimers();
    state.handlers['meetings.liveStatus'] = () => Promise.reject(new Error('offline'));
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    const retry = byId(container, 'live-retry');
    expect(retry?.className).toContain('max-md:min-h-11');
    await run(() => {
      click(retry);
      click(retry);
    });
    await tickClock(1);
    expect(callsOf('meetings.liveStatus')).toHaveLength(2);
    await run(() => click(byId(container, 'live-retry')));
    await tickClock(1);
    expect(callsOf('meetings.liveStatus')).toHaveLength(3);
  });

  it('says the copy failed when reading the clipboard throws', async () => {
    vi.useFakeTimers();
    state.handlers['meetings.liveStatus'] = async () => status({ lines: [line(0)] });
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    vi.stubGlobal('navigator', {
      get clipboard(): never {
        throw new Error('not allowed');
      },
    });
    await run(() => click(byId(container, 'live-copy-transcript')));
    expect(byId(container, 'live-copy-status')?.textContent).toBe(viMessages.meetings.live.copy.failed);
  });
});

describe('malformed values', () => {
  it('drops lines without a usable seq and keeps the rest in order', () => {
    const bad = [line(Number.NaN), line(-1), line(1.5), line(Number.POSITIVE_INFINITY), null as unknown as LiveLine];
    expect(mergeLiveLines([line(2)], [...bad, line(0)]).map((l) => l.seq)).toEqual([0, 2]);
    expect(mergeLiveLines([line(1), ...bad], [])).toEqual([line(1)]);
  });

  it('never sends a cursor that is no count: it goes on from the lines it has', async () => {
    vi.useFakeTimers();
    const cursors: unknown[] = [-5, Number.NaN, null];
    let poll = 0;
    state.handlers['meetings.liveStatus'] = async () => {
      const nextAfterSeq = cursors[poll] as number | null;
      const lines = poll === 0 ? [line(0), line(1)] : [];
      poll += 1;
      return status({ state: 'stopped', lines, nextAfterSeq });
    };
    const { render } = mount();
    await render('m1');
    await tickClock(1);
    for (let i = 0; i < 3; i += 1) {
      await run(() => void state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] }));
      await tickClock(1);
    }
    // The server's own null (nothing contiguous yet) is a real answer: the next poll reads from the start.
    expect(callsOf('meetings.liveStatus')).toEqual([{ meetingId: 'm1' }, { meetingId: 'm1', afterSeq: 1 }, { meetingId: 'm1', afterSeq: 1 }, { meetingId: 'm1' }]);
  });

  it('names only real missing pieces', () => {
    expect(liveGaps([Number.NaN, -1, 3, Number.POSITIVE_INFINITY, 7])).toEqual({ count: '2', list: '3, 7' });
    expect(liveGaps([-1])).toBeNull();
    expect(liveGaps(undefined as unknown as number[])).toBeNull();
    expect(liveGaps(Array.from({ length: 21 }, (_, i) => i))?.list.endsWith('19, ...')).toBe(true);
  });

  it('shows the start for a time that is none', async () => {
    vi.useFakeTimers();
    state.handlers['meetings.liveStatus'] = async () => status({ lines: [line(0, 'a', { startSeconds: Number.NaN, endSeconds: Number.POSITIVE_INFINITY })] });
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    const row = byId(container, 'live-line');
    expect(row?.querySelector('span')?.textContent).toBe('0:00');
    expect(row?.querySelector('span')?.getAttribute('title')).not.toMatch(/NaN|Infinity/);
  });
});

describe('what is shown', () => {
  it('shows a line without direction marks, controls and lone surrogates, in NFC', async () => {
    expect(liveLineText('a\u202Eb\u2066c\u0007d\u0085e\uD800f')).toBe('abcd ef');
    expect(liveLineText('Tie\u0302\u0301ng Vie\u0323\u0302t')).toBe('Tiếng Việt');
    expect(liveLineText('one\r\ntwo')).toBe('one two');
    // A joined emoji stays one.
    expect(liveLineText('\u{1F469}\u200D\u{1F4BB}')).toBe('\u{1F469}\u200D\u{1F4BB}');
    expect(liveLineText(null)).toBe('');

    vi.useFakeTimers();
    state.handlers['meetings.liveStatus'] = async () => status({ lines: [line(0, 'chuyển \u202E000.1')] });
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    expect(byId(container, 'live-line')?.querySelector('p')?.textContent).toBe('chuyển 000.1');
  });

  it('gives every action a 44px target on a phone and announces the notice and the join box', async () => {
    vi.useFakeTimers();
    let current = status({ assemble: PIECES });
    state.handlers['meetings.liveStatus'] = async () => current;
    const { container, render } = mount();
    await render('m1');
    await tickClock(1);
    for (const id of ['live-notes-now', 'live-stop', 'live-assemble-button']) expect(byId(container, id)?.className).toContain('max-md:min-h-11');
    expect(byId(container, 'live-assemble')?.getAttribute('aria-live')).toBe('polite');

    current = status({ state: 'stopped', errorCode: 'AI_STOPPED' });
    await run(() => void state.client.invalidateQueries({ queryKey: ['meetings', 'liveStatus'] }));
    await tickClock(1);
    expect(byId(container, 'live-start')?.className).toContain('max-md:min-h-11');
    expect(byId(container, 'live-notice')?.getAttribute('aria-live')).toBe('polite');
  });
});
